import {
  correctPncReceiptTotal, databaseErrorCode, databaseErrorConstraint, markPncDayNotUsed, readPncDay, readPncMonth, readPncReceipt, readPncSetup, savePncReason, savePncSetup,
  sendPncReceipt, submitPncReceipt, typePncReceipt, undoPncDayNotUsed
} from "@bm/database";
import { randomUUID } from "node:crypto";
import { entryFor, entryForRefused } from "./entry-for";
import { idempotencyKey, requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { monthClosedResponse } from "./month-closed";
import { posJsonRequest, readPosJson } from "./pos-api";
import { authenticatedContext, policyPool } from "./server-context";

/** PNC by day (owner, 14 Nov 2026). Routes under /api/v1/locations/{id}/pnc-days, pnc-receipts and pnc-setup. */
type Params = { params: Promise<{ locationId: string; date?: string; receiptId?: string }> };
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "PNC is unavailable right now.") => success({ code, request_id: randomUUID(), message }, status);
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const isDate = (value: unknown): value is string => typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const isMonth = (value: unknown): value is string => typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])$/u.test(value);
const isCents = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 10_000_000_000;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value: object, expected: string) => Object.keys(value).sort().join(",") === expected;
const invalid = () => error("INVALID_REQUEST", 400, "Check the values and try again.");

function refused(value: unknown): Response {
  const plain: Record<string, [number, string]> = {
    pnc_setup_required: [422, "Ask the owner to set up the PNC safe (Site Name) first."],
    pnc_receipt_not_your_shift: [422, "You can add the PNC receipt during your shift that sends the PNC report. Ask a manager."],
    pnc_receipt_send: [422, "Take the photo again first. After two photos that can't be read you can send it to a manager."],
    pnc_receipt_future: [422, "That day is not over yet. A PNC day ends at 10:00 PM."],
    pnc_receipt_day: [422, "Pick the day printed as Period Ended: a day that is over, within the last year."],
    pnc_receipt_total: [422, "Enter a total from 0.00 to 100,000,000.00."],
    pnc_receipt_same_total: [422, "That is the total already saved."],
    pnc_receipt_version: [409, "Someone changed this receipt. Reload and try again."],
    pnc_receipt_typeable: [409, "This receipt was already saved. Reload to see it."],
    pnc_not_used_day: [422, "Pick today or a day that is over, within the last year."],
    pnc_not_used_day_own: [422, "You can mark today or yesterday. Ask a manager for an earlier day."],
    pnc_not_used_undo_over: [422, "You can undo this only during your shift. Ask a manager."],
    pnc_day_has_receipt: [409, "This day already has a receipt. Reload to see it."],
    pnc_day_receipt_waiting: [409, "A receipt photo for this day is being read or waits for a manager to type its total."],
    pnc_reason: [422, "Write the reason in 1,000 characters or less."],
    pnc_reason_version: [409, "Someone changed the reason. Reload and try again."],
    pnc_difference_changed: [409, "The difference changed since you opened this day. Check the new difference and save again."],
    pnc_setup_values: [422, "Use letters, numbers, - and _ only, as printed on the receipt."],
    pnc_setup_version: [409, "Someone changed the PNC setup. Reload and try again."],
    pnc_setup_site_taken: [409, "That Site Name is already used by another location."]
  };
  const monthClosed = monthClosedResponse(value); if (monthClosed) return monthClosed;
  const constraint = databaseErrorConstraint(value), hit = constraint === undefined ? undefined : plain[constraint];
  if (hit) return error(hit[0] === 409 ? "STATE_CONFLICT" : "INVALID_FIELDS", hit[0], hit[1]);
  const code = databaseErrorCode(value);
  if (["BM404", "42501", "23503"].includes(code)) return error("NOT_FOUND", 404, "PNC is not available for you here.");
  if (["BM409", "40001", "23505"].includes(code)) return error("STATE_CONFLICT", 409, "Something changed. Reload and try again.");
  if (["BM422", "22003", "22007", "22P02", "23514"].includes(code)) return error("INVALID_FIELDS", 422, "Check the values and try again.");
  return error("UNAVAILABLE", 503);
}

async function context(request: Request, params: Params["params"], allowSupport = false) {
  if (!(request.method === "GET" ? requireSameOriginRead(request) : requireSameOrigin(request))) return error("FORBIDDEN", 403);
  const value = await authenticatedContext();
  if (value === null) return error("UNAUTHENTICATED", 401);
  const support = value.policy.supportGrantId ?? null;
  if (value.policy.tenantId === undefined || support !== null && (!allowSupport || request.method !== "GET")) return error("NOT_FOUND", 404);
  const { locationId, date, receiptId } = await params;
  if (uuidString(locationId) === null || (receiptId !== undefined && uuidString(receiptId) === null) || (date !== undefined && !isDate(date))) return error("NOT_FOUND", 404);
  const limited = request.method === "GET"
    ? consumeBusinessReadRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, sessionId: value.session.session.id,
        supportGrantId: support, locationId, operation: "operations.pnc.read" })
    : consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, operation: "operations.pnc.mutate" });
  if (!limited.allowed) return error("RATE_LIMITED", 429);
  return { sessionId: value.session.session.id, supportGrantId: support, locationId, date, receiptId };
}
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (new URL(request.url).searchParams.size !== 0 || !posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null);
  return record(value) ? value : null;
}

/** GET ?month=YYYY-MM: every PNC day of the month (managers and owners), the person's own uploads and what they may do. */
export async function pncDaysGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, true); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, month = query.get("month");
  if (query.size !== 1 || !isMonth(month)) return invalid();
  try { return success(await readPncMonth(policyPool(), { sessionId: ctx.sessionId, supportGrantId: ctx.supportGrantId, locationId: ctx.locationId, month })); }
  catch (e) { return refused(e); }
}

/** GET: the details of one PNC day (managers and owners). */
export async function pncDayGET(request: Request, { params }: Params) {
  const ctx = await context(request, params, true); if (ctx instanceof Response) return ctx;
  if (ctx.date === undefined || new URL(request.url).searchParams.size !== 0) return invalid();
  try { return success(await readPncDay(policyPool(), { sessionId: ctx.sessionId, supportGrantId: ctx.supportGrantId, locationId: ctx.locationId, date: ctx.date })); }
  catch (e) { return refused(e); }
}

/**
 * PUT { reason, expected_version, expected_comparison, expected_difference_cents? }: the reason for the day's difference;
 * an empty reason removes it. expected_comparison is the day read's `comparison` (migration 213): a save after the
 * receipt or drops changed, or from a page without it, is refused so the person sees the current difference first.
 */
export async function pncReasonPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input !== null && typeof input.expected_comparison !== "string") return error("STATE_CONFLICT", 409, "This day changed or the page is out of date. Reload it and save the reason again.");
  const withDifference = input !== null && "expected_difference_cents" in input;
  if (ctx.date === undefined || input === null || !(withDifference ? keys(input, "expected_comparison,expected_difference_cents,expected_version,reason") : keys(input, "expected_comparison,expected_version,reason"))
    || typeof input.reason !== "string" || input.reason.length > 1000
    || !Number.isSafeInteger(input.expected_version) || Number(input.expected_version) < 0
    || (withDifference && input.expected_difference_cents !== null && !Number.isSafeInteger(input.expected_difference_cents))) return invalid();
  try { return success(await savePncReason(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, date: ctx.date,
    reason: input.reason, expectedVersion: Number(input.expected_version),
    expectedDifferenceCents: withDifference ? (input.expected_difference_cents as number | null) : null, expectedComparison: input.expected_comparison as string })); }
  catch (e) { return refused(e); }
}

/** POST { evidence_id, evidence_version, receipt_date? } with an idempotency-key header: add a checked receipt photo for the picked day. */
export async function pncReceiptsPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const key = idempotencyKey(request), input = await body(request);
  const dated = input !== null && "receipt_date" in input;
  if (key === null || input === null || !keys(input, dated ? "evidence_id,evidence_version,receipt_date" : "evidence_id,evidence_version")
    || uuidString(input.evidence_id) === null || !Number.isSafeInteger(input.evidence_version) || Number(input.evidence_version) < 1
    || dated && !isDate(input.receipt_date)) return invalid();
  const forEmployee = entryFor(request);
  if (forEmployee === null) return invalid();
  try { return success(await submitPncReceipt(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, evidenceId: String(input.evidence_id),
    evidenceVersion: Number(input.evidence_version), key, receiptDate: dated ? String(input.receipt_date) : null, forEmployee }), 201); }
  catch (e) { return entryForRefused(e) ? error("FORBIDDEN", 403, "You can’t enter work for this person. Ask the owner.") : refused(e); }
}

/** POST {}: the PNC machine was not used that day. Saves a $0.00 receipt without a photo and compares it as usual. */
export async function pncNotUsedPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (ctx.date === undefined || input === null || Object.keys(input).length !== 0) return invalid();
  try { return success(await markPncDayNotUsed(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, date: ctx.date })); }
  catch (e) { return refused(e); }
}

/** POST { expected_version }: takes "not used" back. */
export async function pncNotUsedUndoPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (ctx.receiptId === undefined || input === null || !keys(input, "expected_version") || !Number.isSafeInteger(input.expected_version)) return invalid();
  try { return success(await undoPncDayNotUsed(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, receiptId: ctx.receiptId, expectedVersion: Number(input.expected_version) })); }
  catch (e) { return refused(e); }
}

/** GET: one upload (the person who uploaded it, managers and owners). */
export async function pncReceiptGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  if (ctx.receiptId === undefined || new URL(request.url).searchParams.size !== 0) return invalid();
  try { return success(await readPncReceipt(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, receiptId: ctx.receiptId })); }
  catch (e) { return refused(e); }
}

/** POST {}: send a receipt that can't be read to the managers (after two tries). */
export async function pncReceiptSendPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (ctx.receiptId === undefined || input === null || Object.keys(input).length !== 0) return invalid();
  try { return success(await sendPncReceipt(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, receiptId: ctx.receiptId })); }
  catch (e) { return refused(e); }
}

/** POST { expected_version, receipt_date, total_cents }: a manager types what the receipt says. */
export async function pncReceiptTotalPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (ctx.receiptId === undefined || input === null || !keys(input, "expected_version,receipt_date,total_cents") || !isDate(input.receipt_date)
    || !isCents(input.total_cents) || !Number.isSafeInteger(input.expected_version)) return invalid();
  try { return success(await typePncReceipt(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, receiptId: ctx.receiptId,
    expectedVersion: Number(input.expected_version), date: input.receipt_date, cents: input.total_cents })); }
  catch (e) { return refused(e); }
}

/** PUT { expected_version, total_cents }: the right total of a saved receipt that was read wrong (managers and owners). */
export async function pncReceiptTotalPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (ctx.receiptId === undefined || input === null || !keys(input, "expected_version,total_cents") || !Number.isSafeInteger(input.expected_version) || !isCents(input.total_cents)) return invalid();
  try { return success(await correctPncReceiptTotal(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, receiptId: ctx.receiptId,
    expectedVersion: Number(input.expected_version), cents: input.total_cents })); }
  catch (e) { return refused(e); }
}

/** GET: Site Name, safe serial and cashier names (managers and owners). */
export async function pncSetupGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  if (new URL(request.url).searchParams.size !== 0) return invalid();
  try { return success(await readPncSetup(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId })); }
  catch (e) { return refused(e); }
}

/** PUT { expected_version, site_name, safe_serial, cashiers: [{ name, membership_id }] } (owners and partners). */
export async function pncSetupPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  const cashiers = input?.cashiers;
  if (input === null || !keys(input, "cashiers,expected_version,safe_serial,site_name") || typeof input.site_name !== "string" || input.site_name.length > 200
    || typeof input.safe_serial !== "string" || input.safe_serial.length > 200 || !Number.isSafeInteger(input.expected_version)
    || !Array.isArray(cashiers) || cashiers.length > 40
    || !cashiers.every((item) => record(item) && keys(item, "membership_id,name") && typeof item.name === "string" && uuidString(item.membership_id) !== null)) return invalid();
  try { return success(await savePncSetup(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, expectedVersion: Number(input.expected_version),
    siteName: input.site_name, safeSerial: input.safe_serial,
    cashiers: (cashiers as Record<string, unknown>[]).map((item) => ({ name: String(item.name), membership_id: String(item.membership_id) })) })); }
  catch (e) { return refused(e); }
}
