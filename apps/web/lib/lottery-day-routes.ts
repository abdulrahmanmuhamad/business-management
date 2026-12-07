import {
  addLotteryCell, addLotteryPhotos, changeLotteryPack, databaseErrorCode, databaseErrorConstraint, fixLotteryPack, readLotteryDay,
  readLotteryPeriod, removeLotteryCell, removeLotteryPhoto, saveLotteryCarryOver, saveLotteryClosings, saveLotteryDay
} from "@bm/database";
import { randomUUID } from "node:crypto";
import { requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { posJsonRequest, readPosJson } from "./pos-api";
import { authenticatedContext, policyPool } from "./server-context";

/** Lottery redesign (owner, 15 Nov 2026). Routes under /api/v1/locations/{id}/lottery-days. */
type Params = { params: Promise<{ locationId: string; packId?: string; cellId?: string; evidenceId?: string }> };
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "Lottery is unavailable right now.", fields?: Readonly<Record<string, string>>) => {
  const reply: { code: string; request_id: string; message: string; fields?: Readonly<Record<string, string>> } = { code, request_id: randomUUID(), message };
  if (fields !== undefined && Object.keys(fields).length > 0) reply.fields = fields;
  return success(reply, status);
};
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const isDate = (value: unknown): value is string => typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const isCents = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000;
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 9999;
const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;
const isUuid = (value: unknown): value is string => uuidString(value) !== null;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
/** The body has exactly the `expected` keys, plus any of the `optional` ones. */
const keys = (value: object, expected: string, optional = "") => {
  const allowed = new Set(optional.split(",").filter(Boolean));
  return Object.keys(value).filter((key) => !allowed.has(key)).sort().join(",") === expected;
};
const invalid = () => error("INVALID_REQUEST", 400, "Check the values and try again.");
const nullable = <T>(value: unknown, check: (item: unknown) => item is T): value is T | null => value === null || check(value);

function refused(value: unknown): Response {
  // [status, message, the request field it is about (FX-02), when it is about one field]
  const plain: Record<string, [number, string, string?]> = {
    lottery_future: [422, "Lottery cannot be entered for a future day."],
    lottery_edit_window: [422, "Only the last 7 days can be entered. Ask a manager for older days."],
    lottery_not_yours: [422, "Only the person who saved it (within 36 hours), a manager (within 36 hours) or the owner can change it."],
    lottery_version: [409, "Someone changed this just now. Reload and try again."],
    lottery_amount: [422, "Enter an amount from 0.00 to 1,000,000.00."],
    lottery_photo: [422, "A photo is not ready yet. Wait until it finishes uploading, or take it again."],
    lottery_photo_used: [409, "That photo is already used."],
    lottery_photo_limit: [422, "Up to 5 photos of each report."],
    lottery_photo_required_machine: [422, "Add a photo of the lottery machine report with the numbers."],
    lottery_photo_required_register: [422, "Add a photo of the register report with the numbers."],
    lottery_photo_last: [422, "Add another photo of this report before taking this one off."],
    lottery_number_range: [422, "That number does not fit this pack. A pack counting down can only go lower; counting up, only higher."],
    lottery_pack_day: [422, "That pack is not in the table on this day."],
    lottery_later_days: [422, "This pack already has closings after this day. Change the latest day instead."],
    lottery_missed_day: [422, "Enter the day before first (Carry over a missed day is off)."],
    lottery_pack_details: [422, "Check the game name, ticket value and opening number."],
    lottery_cell_number: [422, "Cell numbers go from 1 to 999.", "cell_number"],
    lottery_cell_taken: [409, "That cell number is already in the table."],
    lottery_reason: [422, "Say why the pack is fixed.", "reason"]
  };
  const constraint = databaseErrorConstraint(value), hit = constraint === undefined ? undefined : plain[constraint];
  if (hit) {
    // The missed-day message names the day; keep the database's wording for it.
    const message = constraint === "lottery_missed_day" && value instanceof Error ? `${value.message} (Carry over a missed day is off).` : hit[1];
    return error(hit[0] === 409 ? "STATE_CONFLICT" : "INVALID_FIELDS", hit[0], message, hit[0] === 422 && hit[2] !== undefined ? { [hit[2]]: message } : undefined);
  }
  const code = databaseErrorCode(value);
  if (code === "42501") return error("SHIFT_REQUIRED", 403, "Lottery is entered during your shift.");
  if (["BM404", "BM403", "23503"].includes(code)) return error("NOT_FOUND", 404);
  if (["BM409", "40001", "23505"].includes(code)) return error("STATE_CONFLICT", 409, "Someone changed this just now. Reload and try again.");
  if (["BM422", "22003", "22007", "22P02", "23514"].includes(code)) return error("INVALID_FIELDS", 422, "Check the values and try again.");
  return error("UNAVAILABLE", 503);
}

async function context(request: Request, params: Params["params"]) {
  if (!(request.method === "GET" ? requireSameOriginRead(request) : requireSameOrigin(request))) return error("FORBIDDEN", 403);
  const value = await authenticatedContext();
  if (value === null) return error("UNAUTHENTICATED", 401);
  if (value.policy.tenantId === undefined || value.policy.supportGrantId !== undefined) return error("NOT_FOUND", 404);
  const { locationId, packId, cellId, evidenceId } = await params;
  if (!isUuid(locationId) || [packId, cellId, evidenceId].some((item) => item !== undefined && !isUuid(item))) return error("NOT_FOUND", 404);
  const limited = request.method === "GET"
    ? consumeBusinessReadRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, sessionId: value.session.session.id,
        supportGrantId: null, locationId, operation: "operations.lottery.read" })
    : consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, operation: "operations.lottery.mutate" });
  if (!limited.allowed) return error("RATE_LIMITED", 429);
  return { sessionId: value.session.session.id, locationId, packId, cellId, evidenceId };
}
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (new URL(request.url).searchParams.size !== 0 || !posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null);
  return record(value) ? value : null;
}
const PACK_KEYS = ["book_number", "closing", "direction", "game_name", "opening", "ticket_cents"];
function packInput(input: Record<string, unknown>) {
  if (!isText(input.game_name, 80) || !isText(input.book_number, 40) || typeof input.ticket_cents !== "number" || !Number.isSafeInteger(input.ticket_cents)
    || input.ticket_cents < 1 || input.ticket_cents > 100_000 || !isNumber(input.opening) || (input.direction !== "down" && input.direction !== "up")
    || !nullable(input.closing, isNumber)) return null;
  return { gameName: input.game_name, bookNumber: input.book_number, ticketCents: input.ticket_cents, opening: input.opening,
    direction: input.direction as "down" | "up", closing: input.closing };
}

/** GET ?business_date: the day's lines, photos and scratch-off table. */
export async function lotteryDayGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, date = query.get("business_date");
  if (query.size !== 1 || !isDate(date)) return invalid();
  try { return success(await readLotteryDay(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, businessDate: date })); }
  catch (e) { return refused(e); }
}

/** PUT { business_date, expected_version, lotto_register, lotto_actual, scratch_register, payout_register, payout_actual } (cents or null). */
export async function lotteryDayPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  const photos = (value: unknown) => value === undefined || (Array.isArray(value) && value.length <= 5 && value.every(isUuid) && new Set(value).size === value.length);
  if (input === null || !keys(input, "business_date,expected_version,lotto_actual,lotto_register,payout_actual,payout_register,scratch_register", "machine_photos,register_photos")
    || !photos(input.machine_photos) || !photos(input.register_photos)
    || !isDate(input.business_date) || typeof input.expected_version !== "number" || !Number.isSafeInteger(input.expected_version) || input.expected_version < 0
    || ![input.lotto_register, input.lotto_actual, input.scratch_register, input.payout_register, input.payout_actual].every((item) => nullable(item, isCents))) return invalid();
  try {
    return success(await saveLotteryDay(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, businessDate: input.business_date,
      expectedVersion: input.expected_version, lottoRegister: input.lotto_register as number | null, lottoActual: input.lotto_actual as number | null,
      scratchRegister: input.scratch_register as number | null, payoutRegister: input.payout_register as number | null, payoutActual: input.payout_actual as number | null,
      machinePhotos: (input.machine_photos ?? []) as string[], registerPhotos: (input.register_photos ?? []) as string[] }));
  } catch (e) { return refused(e); }
}

/** POST { business_date, kind: machine|register, photos: [evidence ids] } */
export async function lotteryPhotosPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "business_date,kind,photos") || !isDate(input.business_date) || (input.kind !== "machine" && input.kind !== "register")
    || !Array.isArray(input.photos) || input.photos.length < 1 || input.photos.length > 5 || !input.photos.every(isUuid) || new Set(input.photos).size !== input.photos.length) return invalid();
  try { return success(await addLotteryPhotos(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, businessDate: input.business_date,
    kind: input.kind, photos: input.photos as string[] }), 201); }
  catch (e) { return refused(e); }
}

/** DELETE (no body): take a report photo off the day. */
export async function lotteryPhotoDELETE(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  if (ctx.evidenceId === undefined) return invalid();
  try { return success(await removeLotteryPhoto(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, evidenceId: ctx.evidenceId })); }
  catch (e) { return refused(e); }
}

/** POST { business_date, items: [{ pack_id, closing }] } */
export async function lotteryClosingsPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "business_date,items") || !isDate(input.business_date) || !Array.isArray(input.items)
    || input.items.length < 1 || input.items.length > 1000
    || !input.items.every((item) => record(item) && keys(item, "closing,pack_id") && isUuid(item.pack_id) && isNumber(item.closing))) return invalid();
  try {
    return success(await saveLotteryClosings(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, businessDate: input.business_date,
      items: (input.items as { pack_id: string; closing: number }[]).map((item) => ({ packId: item.pack_id, closing: item.closing })) }));
  } catch (e) { return refused(e); }
}

/** POST { business_date, cell_id, expected_pack_id, last_number, reason: sold_out|replaced, game_name, book_number, ticket_cents, opening, direction, closing } */
export async function lotteryPacksPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, ["business_date", "cell_id", "expected_pack_id", "last_number", "reason", ...PACK_KEYS].sort().join(","))
    || !isDate(input.business_date) || !isUuid(input.cell_id) || !isUuid(input.expected_pack_id) || !isNumber(input.last_number)
    || (input.reason !== "sold_out" && input.reason !== "replaced")) return invalid();
  const pack = packInput(input); if (pack === null) return invalid();
  try {
    return success(await changeLotteryPack(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, businessDate: input.business_date,
      cellId: input.cell_id, expectedPackId: input.expected_pack_id, lastNumber: input.last_number, reason: input.reason, ...pack }), 201);
  } catch (e) { return refused(e); }
}

/** PATCH { expected_version, game_name, book_number, ticket_cents, opening, direction, reason }: owner or manager fixes a pack. */
export async function lotteryPackPATCH(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (ctx.packId === undefined || input === null || !keys(input, "book_number,direction,expected_version,game_name,opening,reason,ticket_cents")
    || typeof input.expected_version !== "number" || !Number.isSafeInteger(input.expected_version) || !isText(input.reason, 500)) return invalid();
  const pack = packInput({ ...input, closing: null }); if (pack === null) return invalid();
  try {
    return success(await fixLotteryPack(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, packId: ctx.packId,
      expectedVersion: input.expected_version, gameName: pack.gameName, bookNumber: pack.bookNumber, ticketCents: pack.ticketCents,
      opening: pack.opening, direction: pack.direction, reason: input.reason }));
  } catch (e) { return refused(e); }
}

/** POST { business_date, cell_number, game_name, book_number, ticket_cents, opening, direction, closing } */
export async function lotteryCellsPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, ["business_date", "cell_number", ...PACK_KEYS].sort().join(",")) || !isDate(input.business_date)
    || typeof input.cell_number !== "number" || !Number.isSafeInteger(input.cell_number) || input.cell_number < 1 || input.cell_number > 999) return invalid();
  const pack = packInput(input); if (pack === null) return invalid();
  try {
    return success(await addLotteryCell(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, businessDate: input.business_date,
      cellNumber: input.cell_number, ...pack }), 201);
  } catch (e) { return refused(e); }
}

/** DELETE { business_date, expected_pack_id, last_number }: take a cell out of the table from that day. */
export async function lotteryCellDELETE(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (ctx.cellId === undefined || input === null || !keys(input, "business_date,expected_pack_id,last_number") || !isDate(input.business_date)
    || !isUuid(input.expected_pack_id) || !isNumber(input.last_number)) return invalid();
  try {
    return success(await removeLotteryCell(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, businessDate: input.business_date,
      cellId: ctx.cellId, expectedPackId: input.expected_pack_id, lastNumber: input.last_number }));
  } catch (e) { return refused(e); }
}

/** GET ?from_date&through_date (at most 400 days): owners, partners and managers. */
export async function lotteryPeriodGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, from = query.get("from_date"), through = query.get("through_date");
  if (query.size !== 2 || !isDate(from) || !isDate(through) || through < from) return invalid();
  try { return success(await readLotteryPeriod(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, fromDate: from, throughDate: through })); }
  catch (e) { return refused(e); }
}

/** PUT { carry_over } */
export async function lotterySettingsPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "carry_over") || typeof input.carry_over !== "boolean") return invalid();
  try { return success(await saveLotteryCarryOver(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, carryOver: input.carry_over })); }
  catch (e) { return refused(e); }
}
