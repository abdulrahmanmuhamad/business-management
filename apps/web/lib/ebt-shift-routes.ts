import { createEbtEntry, databaseErrorCode, databaseErrorConstraint, deleteEbtEntry, readEbtDay, readEbtHistory, updateEbtEntry } from "@bm/database";
import { randomUUID } from "node:crypto";
import { requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { posJsonRequest, readPosJson } from "./pos-api";
import { authenticatedContext, policyPool } from "./server-context";

/** EBT by shift (owner, 14 Nov 2026). Routes under /api/v1/locations/{id}/ebt-entries. */
type Params = { params: Promise<{ locationId: string; entryId?: string }> };
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "EBT is unavailable right now.", fields?: Readonly<Record<string, string>>) => {
  const reply: { code: string; request_id: string; message: string; fields?: Readonly<Record<string, string>> } = { code, request_id: randomUUID(), message };
  if (fields !== undefined && Object.keys(fields).length > 0) reply.fields = fields;
  return success(reply, status);
};
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const isDate = (value: unknown): value is string => typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const isCents = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 10_000_000;
const isNote = (value: unknown): value is string => typeof value === "string" && value.length <= 500;
const isPhotos = (value: unknown): value is string[] => Array.isArray(value) && value.length >= 1 && value.length <= 5 && value.every((item) => uuidString(item) !== null)
  && new Set(value).size === value.length;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value: object, expected: string) => Object.keys(value).sort().join(",") === expected;
const invalid = () => error("INVALID_REQUEST", 400, "Check the amount and photos and try again.");

function refused(value: unknown): Response {
  // [status, message, the request field it is about (FX-02), when it is about one field]
  const plain: Record<string, [number, string, string?]> = {
    ebt_entry_photo_required: [422, "Attach a photo of the EBT slip."],
    ebt_entry_photo: [422, "A photo is not ready yet. Wait until it finishes uploading, or take it again."],
    ebt_entry_photo_used: [409, "That photo is already attached to an EBT entry."],
    ebt_entry_edit_window: [422, "Only the last 7 days can be changed. Ask a manager to fix older days."],
    ebt_entry_future: [422, "EBT cannot be entered for a future day."],
    ebt_entry_not_your_shift: [422, "Only the people working this shift can add its EBT. Ask a manager."],
    ebt_entry_not_yours: [422, "Only the person who entered it (within 36 hours) or a manager can change this EBT."],
    ebt_entry_version: [409, "Someone changed this EBT entry. Reload and try again."],
    ebt_entry_shift: [422, "That shift is not on this day."],
    ebt_entry_amount: [422, "Enter an amount from 0.00 to 100,000.00.", "amount_cents"]
  };
  const constraint = databaseErrorConstraint(value), hit = constraint === undefined ? undefined : plain[constraint];
  if (hit) return error(hit[0] === 409 ? "STATE_CONFLICT" : "INVALID_FIELDS", hit[0], hit[1], hit[0] === 422 && hit[2] !== undefined ? { [hit[2]]: hit[1] } : undefined);
  const code = databaseErrorCode(value);
  if (["BM404", "42501", "23503"].includes(code)) return error("NOT_FOUND", 404);
  if (["BM409", "40001", "23505"].includes(code)) return error("STATE_CONFLICT", 409, "Someone changed this EBT. Reload and try again.");
  if (["BM422", "22003", "22007", "22P02", "23514"].includes(code)) return error("INVALID_FIELDS", 422, "Check the amount and photos and try again.");
  return error("UNAVAILABLE", 503);
}

async function context(request: Request, params: Params["params"]) {
  if (!(request.method === "GET" ? requireSameOriginRead(request) : requireSameOrigin(request))) return error("FORBIDDEN", 403);
  const value = await authenticatedContext();
  if (value === null) return error("UNAUTHENTICATED", 401);
  if (value.policy.tenantId === undefined || value.policy.supportGrantId !== undefined) return error("NOT_FOUND", 404);
  const { locationId, entryId } = await params;
  if (uuidString(locationId) === null || (entryId !== undefined && uuidString(entryId) === null)) return error("NOT_FOUND", 404);
  const limited = request.method === "GET"
    ? consumeBusinessReadRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, sessionId: value.session.session.id,
        supportGrantId: null, locationId, operation: "operations.ebt.read" })
    : consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, operation: "operations.ebt.mutate" });
  if (!limited.allowed) return error("RATE_LIMITED", 429);
  return { sessionId: value.session.session.id, locationId, entryId };
}
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (new URL(request.url).searchParams.size !== 0 || !posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null);
  return record(value) ? value : null;
}

/** GET ?business_date=YYYY-MM-DD: the day's shifts, who works them and their EBT entries. */
export async function ebtEntriesGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, date = query.get("business_date");
  if (query.size !== 1 || !isDate(date)) return invalid();
  try { return success(await readEbtDay(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, businessDate: date })); }
  catch (e) { return refused(e); }
}

/** POST { business_date, position, amount_cents, note, photos: [evidence ids] } */
export async function ebtEntriesPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "amount_cents,business_date,note,photos,position") || !isDate(input.business_date)
    || !Number.isInteger(input.position) || Number(input.position) < 0 || Number(input.position) > 6
    || !isCents(input.amount_cents) || !isNote(input.note) || !isPhotos(input.photos)) return invalid();
  try {
    return success(await createEbtEntry(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, businessDate: input.business_date,
      position: Number(input.position), amountCents: input.amount_cents, note: input.note, photos: input.photos }));
  } catch (e) { return refused(e); }
}

/** PATCH { expected_version, amount_cents, note, photos: [evidence ids] | null } */
export async function ebtEntryPATCH(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (ctx.entryId === undefined || input === null || !keys(input, "amount_cents,expected_version,note,photos") || !Number.isSafeInteger(input.expected_version)
    || !isCents(input.amount_cents) || !isNote(input.note) || !(input.photos === null || isPhotos(input.photos))) return invalid();
  try {
    return success(await updateEbtEntry(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, entryId: ctx.entryId,
      expectedVersion: Number(input.expected_version), amountCents: input.amount_cents, note: input.note, photos: input.photos as string[] | null }));
  } catch (e) { return refused(e); }
}

/** DELETE { expected_version } */
export async function ebtEntryDELETE(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (ctx.entryId === undefined || input === null || !keys(input, "expected_version") || !Number.isSafeInteger(input.expected_version)
    || Number(input.expected_version) < 1) return invalid();
  try { return success(await deleteEbtEntry(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, entryId: ctx.entryId,
    expectedVersion: Number(input.expected_version) })); }
  catch (e) { return refused(e); }
}

/** GET ?from_date&through_date (at most 400 days): each day's shift totals, owners and managers only. */
export async function ebtHistoryGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, from = query.get("from_date"), through = query.get("through_date");
  if (query.size !== 2 || !isDate(from) || !isDate(through) || through < from) return invalid();
  try { return success(await readEbtHistory(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, fromDate: from, throughDate: through })); }
  catch (e) { return refused(e); }
}
