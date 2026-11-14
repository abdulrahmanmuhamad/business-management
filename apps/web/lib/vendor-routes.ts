import { archiveVendor, databaseErrorCode, databaseErrorConstraint, deleteVendor, readVendorDirectory, readVendorPayouts, saveVendor } from "@bm/database";
import { randomUUID } from "node:crypto";
import { idempotencyKey, requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { posJsonRequest, readPosJson } from "./pos-api";
import { authenticatedContext, policyPool } from "./server-context";

/** The Vendors page (owner, 14 Nov 2026). Routes under /api/v1/vendor-directory: list with payouts, save, archive, delete. */
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "Vendors are unavailable right now.") => success({ code, request_id: randomUUID(), message }, status);
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const isDate = (value: unknown): value is string => typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value: object, expected: string) => Object.keys(value).sort().join(",") === expected;
const invalid = () => error("INVALID_REQUEST", 400, "Check the values and try again.");

function refused(value: unknown): Response {
  const constraint = databaseErrorConstraint(value), code = databaseErrorCode(value);
  if (constraint === "permanent_vendor_normalized_name_state_conflict") return error("STATE_CONFLICT", 409, "A vendor with that name already exists.");
  if (constraint === "vendor_has_payouts") return error("STATE_CONFLICT", 409, "This vendor has payouts, so it can only be archived.");
  if (constraint === "vendor_needs_location") return error("INVALID_FIELDS", 422, "A vendor must be used at one location at least. Archive or delete it instead.");
  if (code === "42501") return error("FORBIDDEN", 403, "You can only change vendors at the locations you manage. Ask the owner to rename, archive or delete a vendor other locations also use.");
  if (code === "BM404") return error("NOT_FOUND", 404, "Vendors are not available for you here.");
  if (["BM409", "40001", "23505"].includes(code)) return error("STATE_CONFLICT", 409, "Something changed. Reload and try again.");
  if (["BM422", "22003", "22007", "22P02", "23514"].includes(code) || value instanceof TypeError) return error("INVALID_FIELDS", 422, "Check the values and try again.");
  return error("UNAVAILABLE", 503);
}

async function context(request: Request, mutation: boolean) {
  if (!(mutation ? requireSameOrigin(request) : requireSameOriginRead(request))) return error("FORBIDDEN", 403);
  const value = await authenticatedContext();
  if (value === null) return error("UNAUTHENTICATED", 401);
  if (value.policy.tenantId === undefined || (value.policy.supportGrantId ?? null) !== null) return error("NOT_FOUND", 404);
  const limited = mutation
    ? consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, operation: "operations.vendors.mutate" })
    : consumeBusinessReadRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, sessionId: value.session.session.id,
        supportGrantId: null, locationId: "00000000-0000-0000-0000-000000000000", operation: "operations.vendors.read" });
  if (!limited.allowed) return error("RATE_LIMITED", 429);
  return { sessionId: value.session.session.id };
}
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (new URL(request.url).searchParams.size !== 0 || !posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null);
  return record(value) ? value : null;
}
const maybeId = (value: string | null) => value === null || value === "" ? null : uuidString(value);

/** GET ?from=&through=[&location=][&archived=1]: every vendor with what was paid in the period. */
export async function vendorDirectoryGET(request: Request) {
  const ctx = await context(request, false); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, from = query.get("from"), through = query.get("through"), location = maybeId(query.get("location"));
  const archived = query.get("archived");
  if (!isDate(from) || !isDate(through) || from > through || (query.get("location") !== null && query.get("location") !== "" && location === null)
    || (archived !== null && archived !== "1") || [...query.keys()].some((key) => !["from", "through", "location", "archived"].includes(key))) return invalid();
  try { return success(await readVendorDirectory(policyPool(), { sessionId: ctx.sessionId, locationId: location, from, through, showArchived: archived === "1" })); }
  catch (e) { return refused(e); }
}

/** POST { vendor_id | null, name, location_ids, join_existing } with an idempotency-key header: add or edit a vendor. */
export async function vendorDirectoryPOST(request: Request) {
  const ctx = await context(request, true); if (ctx instanceof Response) return ctx;
  const key = idempotencyKey(request), input = await body(request);
  if (key === null || input === null || !keys(input, "join_existing,location_ids,name,vendor_id") || typeof input.name !== "string" || input.name.trim() === ""
    || input.name.length > 200 || typeof input.join_existing !== "boolean" || !Array.isArray(input.location_ids) || input.location_ids.length > 100
    || input.location_ids.some((id) => typeof id !== "string" || uuidString(id) === null)
    || (input.vendor_id !== null && (typeof input.vendor_id !== "string" || uuidString(input.vendor_id) === null))) return invalid();
  try { return success(await saveVendor(policyPool(), { sessionId: ctx.sessionId, vendorId: input.vendor_id === null ? null : String(input.vendor_id), name: input.name,
    locationIds: input.location_ids.map(String), joinExisting: input.join_existing, key }), 200); }
  catch (e) { return refused(e); }
}

/** GET ?from=&through=&(vendor_id=|other=)[&location=]: the payouts behind one row. */
export async function vendorPayoutsGET(request: Request) {
  const ctx = await context(request, false); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, from = query.get("from"), through = query.get("through");
  const vendor = maybeId(query.get("vendor_id")), other = query.get("other"), location = maybeId(query.get("location"));
  if (!isDate(from) || !isDate(through) || from > through || (query.get("vendor_id") !== null && vendor === null) || (vendor === null) === (other === null || other.trim() === "")
    || (other !== null && other.length > 200) || (query.get("location") !== null && query.get("location") !== "" && location === null)
    || [...query.keys()].some((key) => !["from", "through", "vendor_id", "other", "location"].includes(key))) return invalid();
  try { return success(await readVendorPayouts(policyPool(), { sessionId: ctx.sessionId, vendorId: vendor, otherName: vendor === null ? other : null, locationId: location, from, through })); }
  catch (e) { return refused(e); }
}

/** POST { vendor_id, archive }: hide a vendor from the payout list, or bring it back. */
export async function vendorArchivePOST(request: Request) {
  const ctx = await context(request, true); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "archive,vendor_id") || typeof input.archive !== "boolean" || typeof input.vendor_id !== "string" || uuidString(input.vendor_id) === null) return invalid();
  try { return success(await archiveVendor(policyPool(), { sessionId: ctx.sessionId, vendorId: input.vendor_id, archive: input.archive })); }
  catch (e) { return refused(e); }
}

/** POST { vendor_id }: delete a vendor that has no payouts. */
export async function vendorDeletePOST(request: Request) {
  const ctx = await context(request, true); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "vendor_id") || typeof input.vendor_id !== "string" || uuidString(input.vendor_id) === null) return invalid();
  try { return success(await deleteVendor(policyPool(), { sessionId: ctx.sessionId, vendorId: input.vendor_id })); }
  catch (e) { return refused(e); }
}
