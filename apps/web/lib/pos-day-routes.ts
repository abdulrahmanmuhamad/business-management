import { checkCancelled } from "./export-budget";
import { withCustomerExportBudget } from "./customer-export-budget";
import {
  databaseErrorCode, databaseErrorConstraint, decidePosDoc, fixPosDoc, readMyWork, readPosReadStates, readPosDayGallons, readPosDoc, readPosPage, readPosRange, readPosSetup, reviewPosDoc, savePosFuelNames,
  savePosSetup, submitPosDoc, type PosGrade, type PosRegister, type PosValues
} from "@bm/database";
import { randomUUID } from "node:crypto";
import { entryFor, entryForRefused } from "./entry-for";
import { idempotencyKey, requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { posJsonRequest, readPosJson } from "./pos-api";
import { ExportRefused, exportRefusedResponse, withExportBudget } from "./export-budget";
import { authenticatedContext, policyPool } from "./server-context";
import { posSalesReport, posTillsReport } from "./pos-report";
import { posReportPdf, posReportTable, posReportXlsx } from "./pos-report-export";
import { authorize } from "@bm/domain";

/** POS day reports and tills (owner, 18 Nov 2026). Routes under /api/v1/locations/{id}/pos. */
type Params = { params: Promise<{ locationId: string; docId?: string }> };
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "POS reports are unavailable right now.") => success({ code, request_id: randomUUID(), message }, status);
const isDate = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value: object, expected: string) => Object.keys(value).sort().join(",") === expected;
const invalid = () => error("INVALID_REQUEST", 400, "Check the values and try again.");
const GRADES: readonly PosGrade[] = ["regular", "mid", "premium", "diesel", "not_fuel"];

function refused(value: unknown): Response {
  const plain: Record<string, [number, string]> = {
    pos_photos: [422, "Add between 1 and 8 photos of the report."],
    pos_photo: [422, "A photo is not ready. Take it again."],
    pos_date: [422, "Pick a day that has started (employees: today or yesterday)."],
    pos_not_your_shift: [422, "You can send this during your shift (or its grace time after it ends)."],
    pos_till_off: [422, "POS till is switched off at this store."],
    pos_register: [422, "That register is not set up for this shift."],
    pos_register_required: [422, "This register is required. Take photos of its till report."],
    pos_someone_else: [409, "Someone else already sent this report."],
    pos_already_saved: [409, "This report is already saved. Ask a manager to fix it."],
    pos_not_read: [422, "The numbers are not read yet. Wait a moment, or use “Something’s wrong”."],
    pos_doc_version: [409, "This report changed. Reload and try again."],
    pos_values: [422, "Check the numbers and try again."],
    pos_setup_version: [409, "Someone changed the POS setup. Reload and try again."],
    pos_range: [422, "Pick a period of at most 400 days."]
  };
  const constraint = databaseErrorConstraint(value), hit = constraint === undefined ? undefined : plain[constraint];
  if (hit) return error(hit[0] === 409 ? "STATE_CONFLICT" : "INVALID_FIELDS", hit[0], hit[1]);
  const code = databaseErrorCode(value);
  if (["BM404", "42501", "23503"].includes(code)) return error("NOT_FOUND", 404, "POS reports are not available for you here.");
  if (["BM409", "40001", "23505"].includes(code)) return error("STATE_CONFLICT", 409, "Something changed. Reload and try again.");
  if (["BM422", "22003", "22007", "22P02", "23514"].includes(code)) return error("INVALID_FIELDS", 422, "Check the values and try again.");
  return error("UNAVAILABLE", 503);
}

async function context(request: Request, params: Params["params"]) {
  if (!(request.method === "GET" ? requireSameOriginRead(request) : requireSameOrigin(request))) return error("FORBIDDEN", 403);
  const value = await authenticatedContext();
  if (value === null) return error("UNAUTHENTICATED", 401);
  if (value.policy.tenantId === undefined || value.policy.supportGrantId !== undefined) return error("NOT_FOUND", 404);
  const { locationId, docId } = await params;
  if (uuidString(locationId) === null || (docId !== undefined && uuidString(docId) === null)) return error("NOT_FOUND", 404);
  const limited = request.method === "GET"
    ? consumeBusinessReadRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, sessionId: value.session.session.id,
        supportGrantId: null, locationId, operation: "operations.pos.read" })
    : consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, operation: "operations.pos.mutate" });
  if (!limited.allowed) return error("RATE_LIMITED", 429);
  return { sessionId: value.session.session.id, locationId, docId };
}
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (new URL(request.url).searchParams.size !== 0 || !posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null);
  return record(value) ? value : null;
}

const cents = (value: unknown, signed = false) => value === null || typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= 99_999_999_999 && (signed || value >= 0);
/** The numbers a manager types when fixing a report; the database checks them again. */
export function posValues(kind: "day" | "till", value: unknown): PosValues | null {
  if (!record(value)) return null;
  if (kind === "till") {
    if (!keys(value, "fuel_sales,merch_sales,sales,short_over,tax,total_sales")) return null;
    return ["sales", "tax", "total_sales", "fuel_sales", "merch_sales"].every((key) => cents(value[key])) && cents(value.short_over, true) ? value as unknown as PosValues : null;
  }
  // Someone who may not see "Payment out" sends the report without it; the database keeps the stored figure (SEC-06).
  const withPay = "payment_out" in value;
  if (!keys(value, withPay ? "discounts,fuel_sales,grades,merch_sales,payment_out,taxes,total_sales" : "discounts,fuel_sales,grades,merch_sales,taxes,total_sales")) return null;
  if (!["total_sales", "fuel_sales", "merch_sales", "taxes", ...(withPay ? ["payment_out"] : [])].every((key) => cents(value[key])) || !cents(value.discounts, true)) return null;
  const grades = value.grades;
  if (!Array.isArray(grades) || grades.length > 12 || !grades.every((line) => record(line) && keys(line, "cents,gallons,grade,name")
    && typeof line.name === "string" && line.name.length >= 1 && line.name.length <= 40 && GRADES.includes(line.grade as PosGrade)
    && (line.gallons === null || typeof line.gallons === "string" && /^\d{1,6}(\.\d{1,3})?$/u.test(line.gallons)) && cents(line.cents))) return null;
  return value as unknown as PosValues;
}

/**
 * GET /api/v1/locations/{id}/my-work: what this person still owes on their own shifts here (Codex DASH-01). The
 * server picks today's business date, so a page left open overnight asks for the right day (DASH-05).
 */
export async function myWorkGET(request: Request, ctx: Params) {
  const value = await context(request, ctx.params);
  if (value instanceof Response) return value;
  if (new URL(request.url).searchParams.size !== 0) return invalid();
  try { return success(await readMyWork(policyPool(), value)); } catch (e) { return refused(e); }
}

/** GET /pos/reading?ids=a,b: whether these photos are still being read (PR 5; light check instead of the whole page). */
export async function posReadingGET(request: Request, ctx: Params) {
  const value = await context(request, ctx.params);
  if (value instanceof Response) return value;
  const params = new URL(request.url).searchParams, raw = params.get("ids") ?? "";
  const ids = raw.split(",").filter((id) => id !== "");
  if (params.size !== 1 || ids.length === 0 || ids.length > 20 || ids.some((id) => uuidString(id) === null)) return invalid();
  try { return success({ docs: await readPosReadStates(policyPool(), { ...value, ids }) }); } catch (e) { return refused(e); }
}

/** GET ?date=YYYY-MM-DD: the day report, the tills and what the person may do. */
export async function posPageGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, date = query.get("date");
  if (query.size !== 1 || !isDate(date)) return invalid();
  try { return success(await readPosPage(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, date })); }
  catch (e) { return refused(e); }
}

/** POST { kind, business_date, shift_position, register_no, photos, not_used } with an idempotency-key header. */
export async function posDocsPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const key = idempotencyKey(request), input = await body(request);
  if (key === null || input === null || !keys(input, "business_date,kind,not_used,photos,register_no,shift_position")
    || (input.kind !== "day" && input.kind !== "till") || !isDate(input.business_date) || typeof input.not_used !== "boolean"
    || !Array.isArray(input.photos) || input.photos.length > 8 || !input.photos.every((item) => uuidString(item) !== null)
    || !(input.shift_position === null || Number.isSafeInteger(input.shift_position)) || !(input.register_no === null || Number.isSafeInteger(input.register_no))) return invalid();
  const forEmployee = entryFor(request);
  if (forEmployee === null) return invalid();
  try {
    return success(await submitPosDoc(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, key, forEmployee, command: {
      kind: input.kind, business_date: input.business_date, shift_position: input.shift_position as number | null,
      register_no: input.register_no as number | null, photos: input.photos as string[], not_used: input.not_used } }), 201);
  } catch (e) { return entryForRefused(e) ? error("FORBIDDEN", 403, "You can’t enter work for this person. Ask the owner.") : refused(e); }
}

/** GET: one report (its sender, the day report's sender, managers and owners). */
export async function posDocGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  if (ctx.docId === undefined || new URL(request.url).searchParams.size !== 0) return invalid();
  try { return success(await readPosDoc(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, docId: ctx.docId })); }
  catch (e) { return refused(e); }
}

/** POST { action: "save" | "flag", note, expected_version }. */
export async function posDocReviewPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (ctx.docId === undefined || input === null || !keys(input, "action,expected_version,note")
    || (input.action !== "save" && input.action !== "flag" && input.action !== "use" && input.action !== "keep")
    || !(input.note === null || typeof input.note === "string" && input.note.length <= 500) || !Number.isSafeInteger(input.expected_version)) return invalid();
  // "use" / "keep": a manager or owner chooses between a new scan and the report in use.
  if (input.action === "use" || input.action === "keep") {
    try { return success(await decidePosDoc(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, docId: ctx.docId, action: input.action,
      note: typeof input.note === "string" && input.note.trim() !== "" ? input.note.trim() : null, expectedVersion: Number(input.expected_version) })); }
    catch (e) { return refused(e); }
  }
  try { return success(await reviewPosDoc(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, docId: ctx.docId, action: input.action,
    note: input.note as string | null, expectedVersion: Number(input.expected_version) })); }
  catch (e) { return refused(e); }
}

/** PUT { kind, values, expected_version, note? }: a manager or owner fixes the numbers, with an optional note. */
export async function posDocFixPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (ctx.docId === undefined || input === null || !(keys(input, "expected_version,kind,values") || keys(input, "expected_version,kind,note,values"))
    || (input.kind !== "day" && input.kind !== "till") || !Number.isSafeInteger(input.expected_version)
    || !(input.note === undefined || input.note === null || typeof input.note === "string" && input.note.length <= 500)) return invalid();
  const values = posValues(input.kind, input.values);
  if (values === null) return invalid();
  try { return success(await fixPosDoc(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, docId: ctx.docId, values,
    expectedVersion: Number(input.expected_version), note: typeof input.note === "string" && input.note.trim() !== "" ? input.note.trim() : null })); }
  catch (e) { return refused(e); }
}

/** GET: POS setup. PUT { expected_version, till_on, alert_minor_units, registers }: owners and managers. */
export async function posSetupGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  if (new URL(request.url).searchParams.size !== 0) return invalid();
  try { return success(await readPosSetup(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId })); }
  catch (e) { return refused(e); }
}
export async function posSetupPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "alert_minor_units,expected_version,registers,till_on") || typeof input.till_on !== "boolean"
    || !Number.isSafeInteger(input.expected_version) || !(input.alert_minor_units === null || Number.isSafeInteger(input.alert_minor_units)
      && Number(input.alert_minor_units) >= 1 && Number(input.alert_minor_units) <= 100_000_000)
    || !Array.isArray(input.registers) || input.registers.length > 54 || !input.registers.every((item) => record(item)
      && keys(item, "pos_number,register_no,required,shift_position") && Number.isSafeInteger(item.shift_position) && Number(item.shift_position) >= 1
      && Number(item.shift_position) <= 6 && Number.isSafeInteger(item.register_no) && Number(item.register_no) >= 1 && Number(item.register_no) <= 9
      && typeof item.required === "boolean" && (item.pos_number === null || typeof item.pos_number === "string" && item.pos_number.length <= 20))) return invalid();
  try { return success(await savePosSetup(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, command: {
    expected_version: Number(input.expected_version), till_on: input.till_on, alert_minor_units: input.alert_minor_units as number | null,
    registers: input.registers as PosRegister[] } })); }
  catch (e) { return refused(e); }
}

/** PUT { names: [{ printed, grade }] }: owners and managers change which grade a printed fuel name is. */
export async function posFuelNamesPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "names") || !Array.isArray(input.names) || input.names.length < 1 || input.names.length > 60
    || !input.names.every((item) => record(item) && keys(item, "grade,printed") && typeof item.printed === "string" && item.printed.length <= 40
      && GRADES.includes(item.grade as PosGrade))) return invalid();
  try { return success(await savePosFuelNames(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId,
    names: input.names as { printed: string; grade: PosGrade }[] })); }
  catch (e) { return refused(e); }
}

/** GET ?date=YYYY-MM-DD: the checked day report's gallons per grade, for the Fuel page's "Gallons sold" boxes. */
export async function posGallonsGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, date = query.get("date");
  if (query.size !== 1 || !isDate(date)) return invalid();
  try { return success(await readPosDayGallons(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, date })); }
  catch (e) { return refused(e); }
}

/** GET ?kind=sales|tills&from&through: a POS report for the period (managers and owners; an employee gets only their own tills). */
export async function posReportGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, kind = query.get("kind"), from = query.get("from"), through = query.get("through");
  if ([...query.keys()].some((key) => !["kind", "from", "through"].includes(key)) || (kind !== "sales" && kind !== "tills") || !isDate(from) || !isDate(through) || from > through) return invalid();
  try {
    const range = await readPosRange(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, from, through });
    return success(kind === "sales" ? posSalesReport(range, from, through) : posTillsReport(range, from, through));
  } catch (e) { return refused(e); }
}

/** GET ?kind=sales|tills&from&through&format=xlsx|pdf: the same report as a file (people who may export reports). */
export async function posReportExportGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, kind = query.get("kind"), from = query.get("from"), through = query.get("through"), format = query.get("format");
  if ([...query.keys()].some((key) => !["kind", "from", "through", "format", "place"].includes(key)) || (kind !== "sales" && kind !== "tills") || !isDate(from) || !isDate(through)
    || from > through || (format !== "xlsx" && format !== "pdf")) return invalid();
  const current = await authenticatedContext();
  if (current === null || !authorize(current.policy, { locationId: ctx.locationId, feature: "financial_reports", action: "export", fields: ["reports.*"] }).allowed) return error("NOT_FOUND", 404, "Report downloads are not available for you here.");
  const place = (query.get("place") ?? "").replace(/[\u0000-\u001f]/gu, "").slice(0, 80) || "Store";
  // Audit PERF-EXPORT-01: at most 400 days per file, inside the export budget.
  if (Date.parse(`${through}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) > 399 * 86_400_000) return exportRefusedResponse(new ExportRefused("too_large")) ?? invalid();
  let range: Awaited<ReturnType<typeof readPosRange>>;
  try { range = await readPosRange(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, from, through }); }
  catch (e) { return refused(e); }
  const revalidate = async () => {
    const fresh = await authenticatedContext(request.headers);
    if (fresh === null || fresh.session.session.id !== ctx.sessionId || fresh.policy.tenantId !== current.policy.tenantId
      || fresh.policy.supportGrantId !== undefined || !authorize(fresh.policy, { locationId: ctx.locationId, feature: "financial_reports", action: "export", fields: ["reports.*"] }).allowed) return false;
    await readPosRange(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, from, through }); return true;
  };
  if(current.policy.tenantId===undefined)return error("NOT_FOUND",404);
  return withCustomerExportBudget(policyPool(), { sessionId: ctx.sessionId,actorId: current.session.user.id,expectedTenantId: current.policy.tenantId,revalidate }, request.signal, async (budgetSignal, localPersonKey) => {
  try { return await withExportBudget(localPersonKey, budgetSignal, async () => {
    const table = posReportTable(kind, place, kind === "sales" ? posSalesReport(range, from, through) : posTillsReport(range, from, through));
    const file = format === "xlsx" ? await posReportXlsx(table) : await posReportPdf(table);
    if (!(await revalidate()))
      return error("NOT_FOUND", 404, "Report downloads are not available for you here.");
    checkCancelled(budgetSignal);
    return new Response(new Uint8Array(file), { headers: {
      "content-type": format === "xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/pdf",
      "content-disposition": `attachment; filename="pos-${kind}-${from}-to-${through}.${format}"`, "cache-control": "no-store, private", "x-content-type-options": "nosniff" } });
  }); } catch (e) { return exportRefusedResponse(e) ?? refused(e); }
  });
}
