import { checkCancelled } from "./export-budget";
import { withCustomerExportBudget } from "./customer-export-budget";
import {
  readFuelEarnings, saveFuelEarnings, readFuelInvoice, saveFuelInvoice, listFuelInvoices, type FuelInvoiceLine, addFuelLedgerPhoto, changeFuelLedgerDelivery, databaseErrorConstraint, editFuelLedgerTable, raiseFuelLedgerAlert, readFuelLedger, readFuelLedgerSummary, recordFuelLedgerDelivery,
  changeFuelLedgerStart, decideFuelPhotoReview, readFuelPhotoReview, removeFuelLedgerPhoto, saveFuelLedgerDay, saveFuelLedgerExplanation, saveFuelLedgerSettings, setFuelLedgerStart, type FuelLedgerData
} from "@bm/database";
import { randomUUID } from "node:crypto";
import { uuidString } from "./api-security";
import { current, failure, success } from "./fuel-routes";
import { addDays, ledgerMonth, monthOf, shiftMonth, type FuelProduct } from "./fuel-ledger";
import { exportRefusedResponse, withExportBudget } from "./export-budget";
import { renderFuelLedgerCsv, renderFuelLedgerPdf } from "./fuel-ledger-export";
import { posJsonRequest, readPosJson } from "./pos-api";
import { authenticatedContext, policyPool } from "./server-context";

type Params = { params: Promise<{ locationId: string; deliveryId?: string; photoId?: string; recordId?: string }> };
const PRODUCTS: readonly FuelProduct[] = ["regular", "premium", "diesel", "mid"];
const DATE = /^\d{4}-\d{2}-\d{2}$/u, MONTH = /^\d{4}-\d{2}$/u;
const isProduct = (value: unknown): value is FuelProduct => typeof value === "string" && (PRODUCTS as readonly string[]).includes(value);
const isDate = (value: unknown): value is string => typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const isMonth = (value: unknown): value is string => typeof value === "string" && MONTH.test(value) && isDate(`${value}-01`);
const isGallons = (value: unknown, min = 0): value is number => typeof value === "number" && Number.isInteger(value) && value >= min && value <= 1_000_000;
const isGallonsOrNull = (value: unknown): value is number | null => value === null || isGallons(value);
const keys = (value: object, expected: string) => Object.keys(value).sort().join(",") === expected;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Plain reasons a person can act on; everything else keeps the usual Fuel error. */
function refused(value: unknown): Response {
  const constraint = databaseErrorConstraint(value);
  const plain: Record<string, [number, string]> = {
    fuel_ledger_edit_window: [422, "Only the last 7 days can be changed. Ask a manager to fix older days."],
    fuel_ledger_no_start: [422, "Set the starting inventory for this tank first."],
    fuel_ledger_start_exists: [409, "The starting inventory is already set. The owner can change the start date."],
    fuel_ledger_start_owner: [403, "Only the owner can change the start date."],
    fuel_photo_review_owner: [403, "Only the owner can decide about old photos."],
    fuel_ledger_settings_conflict: [409, "Someone changed the fuel setup. Reload and try again."],
    fuel_ledger_photo_required: [422, "Attach a photo of the delivery invoice."],
    fuel_ledger_photo: [422, "An invoice photo is not ready yet. Wait until it finishes uploading, or take it again."],
    fuel_ledger_photo_used: [409, "That photo is already attached to a delivery."],
    fuel_ledger_last_photo: [422, "A delivery keeps at least one invoice photo. Add the new one first."],
    fuel_model_start: [422, "A change starts on the 1st of a month that is not closed."],
    fuel_rates_start: [422, "Pick when the new rates start."],
    fuel_rate_value: [422, "A commission is dollars per gallon with up to 4 decimals, for example $0.0800."],
    fuel_invoice_total: [422, "The lines do not add up to the total."],
    fuel_invoice_lines: [422, "Check the invoice lines: each needs a grade or a name, and numbers."],
    fuel_invoice_amount: [422, "Each line needs its amount."],
    fuel_invoice_header: [422, "Write the supplier and the invoice number."],
    fuel_invoice_commission: [422, "This station earns a commission on that day, so the delivery has no cost."],
    fuel_invoice_conflict: [409, "Someone saved this invoice meanwhile. Reload and check it."]
  };
  const hit = constraint === undefined ? undefined : plain[constraint];
  if (hit) return success({ code: hit[0] === 409 ? "STATE_CONFLICT" : "INVALID_FIELDS", request_id: randomUUID(), message: hit[1] }, hit[0]);
  return failure(value);
}

async function context(request: Request, params: Params["params"]) {
  const value = await current(request); if (value instanceof Response) return value;
  const { locationId, deliveryId, photoId, recordId } = await params;
  if (uuidString(locationId) === null || (deliveryId !== undefined && uuidString(deliveryId) === null) || (photoId !== undefined && uuidString(photoId) === null)
    || (recordId !== undefined && uuidString(recordId) === null)) return failure({ code: "BM404" });
  if (value.policy.supportGrantId !== undefined) return failure({ code: "BM404" });
  const role = value.policy.membership?.role;
  return { sessionId: value.session.session.id, userId: value.session.user.id, tenantId: value.policy.tenantId, locationId, deliveryId, photoId, recordId, owner: role === "primary_owner" || role === "partner" || value.policy.membership?.storePartner === true };
}
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (new URL(request.url).searchParams.size !== 0 || !posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null);
  return record(value) ? value : null;
}
const invalid = () => success({ code: "INVALID_REQUEST", request_id: randomUUID(), message: "Check the numbers and try again." }, 400);

const lastDay = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);

/**
 * After a change: recalculate the changed month and every later month up to today's, and send owners and managers one
 * notice per month, tank and reason when a check fails. A failure here never undoes the saved change.
 */
async function checkMonths(sessionId: string, locationId: string, fromDate: string) {
  try {
    const today = (await readFuelLedger(policyPool(), { sessionId, locationId, throughDate: fromDate })).today;
    const full = await readFuelLedger(policyPool(), { sessionId, locationId, throughDate: today });
    for (let month = monthOf(fromDate); month <= monthOf(full.today); month = shiftMonth(month, 1)) {
      for (const product of full.tank_products) {
        const result = ledgerMonth(full, product, month);
        if (result.varianceFailed) await raiseFuelLedgerAlert(policyPool(), { sessionId, locationId, month: `${month}-01`, product, reason: "variance" });
        if (result.shortageRun) await raiseFuelLedgerAlert(policyPool(), { sessionId, locationId, month: `${month}-01`, product, reason: "shortage_run" });
      }
    }
  } catch { /* the notice is best effort; the page shows the red warning anyway */ }
}

/** GET ?through=YYYY-MM-DD: everything the Fuel page needs up to that date (the page calculates the table). */
export async function fuelLedgerGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, through = query.get("through");
  if ([...query.keys()].some((key) => key !== "through") || !isDate(through)) return invalid();
  try {
    const data = await readFuelLedger(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, throughDate: through });
    // The owner (and partners) may move the start of the table.
    return success({ ...data, can_change_start: ctx.owner });
  }
  catch (e) { return refused(e); }
}

/** PUT settings: { expected_version, diesel_enabled, mid_mode, capacities: {regular, premium, diesel, mid} } */
export async function fuelLedgerSettingsPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  const caps = input?.capacities;
  if (input === null || !keys(input, "capacities,diesel_enabled,expected_version,mid_mode") || !Number.isSafeInteger(input.expected_version)
    || typeof input.diesel_enabled !== "boolean" || !["none", "split", "tank"].includes(String(input.mid_mode)) || !record(caps)
    || !keys(caps, "diesel,mid,premium,regular") || !Object.values(caps).every((value) => value === null || isGallons(value, 1))) return invalid();
  try {
    return success(await saveFuelLedgerSettings(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId,
      expectedVersion: Number(input.expected_version), dieselEnabled: input.diesel_enabled, midMode: input.mid_mode as "none" | "split" | "tank",
      capacities: caps as Record<FuelProduct, number | null> }));
  } catch (e) { return refused(e); }
}

/** PUT starting inventory (owner only): move the start. { starts: [{product, start_date, opening}] } */
export async function fuelLedgerStartPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request), starts = input?.starts;
  if (input === null || !keys(input, "starts") || !Array.isArray(starts) || starts.length < 1 || starts.length > 4 || !starts.every((item) =>
    record(item) && keys(item, "opening,product,start_date") && isProduct(item.product) && isDate(item.start_date) && isGallons(item.opening))) return invalid();
  try {
    return success(await changeFuelLedgerStart(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId,
      starts: starts as { product: FuelProduct; start_date: string; opening: number }[] }));
  } catch (e) { return refused(e); }
}

/** POST starting inventory: { starts: [{product, start_date, opening}] } */
export async function fuelLedgerStartPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request), starts = input?.starts;
  if (input === null || !keys(input, "starts") || !Array.isArray(starts) || starts.length < 1 || starts.length > 4 || !starts.every((item) =>
    record(item) && keys(item, "opening,product,start_date") && isProduct(item.product) && isDate(item.start_date) && isGallons(item.opening))) return invalid();
  try {
    const result = await setFuelLedgerStart(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId,
      starts: starts as { product: FuelProduct; start_date: string; opening: number }[] });
    return success(result);
  } catch (e) { return refused(e); }
}

/** POST a day's sales and closing: { business_date, entries: [{product, field: sold|closing, value}] } */
export async function fuelLedgerDayPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request), entries = input?.entries;
  if (input === null || !keys(input, "business_date,entries") || !isDate(input.business_date) || !Array.isArray(entries) || entries.length < 1
    || entries.length > 8 || !entries.every((item) => record(item) && keys(item, "field,product,value") && isProduct(item.product)
      && (item.field === "sold" || item.field === "closing") && isGallonsOrNull(item.value))) return invalid();
  try {
    const result = await saveFuelLedgerDay(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, businessDate: input.business_date,
      entries: entries as { product: FuelProduct; field: "sold" | "closing"; value: number | null }[] });
    await checkMonths(ctx.sessionId, ctx.locationId, input.business_date);
    return success(result);
  } catch (e) { return refused(e); }
}

/** POST a delivery: { business_date, items: [{product, gross, net}], photos: [evidence id, ...1 to 10] } */
export async function fuelLedgerDeliveryPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request), items = input?.items;
  const photos = input?.photos;
  if (input === null || !keys(input, "business_date,items,photos") || !isDate(input.business_date) || !Array.isArray(items) || items.length < 1 || items.length > 4
    || !items.every((item) => record(item) && keys(item, "gross,net,product") && isProduct(item.product) && isGallons(item.gross) && isGallons(item.net, 1))
    || new Set(items.map((item) => (item as { product: string }).product)).size !== items.length
    || !Array.isArray(photos) || photos.length > 10 || !photos.every((item) => typeof item === "string" && uuidString(item) !== null)
    || new Set(photos).size !== photos.length) return invalid();
  if (photos.length === 0) return refused({ code: "BM422", constraint: "fuel_ledger_photo_required" });
  try {
    const result = await recordFuelLedgerDelivery(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, businessDate: input.business_date,
      items: items as { product: FuelProduct; gross: number; net: number }[], photos: photos as string[] });
    await checkMonths(ctx.sessionId, ctx.locationId, input.business_date);
    return success(result, 201);
  } catch (e) { return refused(e); }
}

/** PATCH a delivery: { expected_version, gross, net } to fix it, or { expected_version, cancel: true } to remove it. */
export async function fuelLedgerDeliveryPATCH(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || ctx.deliveryId === undefined || !Number.isSafeInteger(input.expected_version)) return invalid();
  const cancel = keys(input, "cancel,expected_version") && input.cancel === true;
  if (!cancel && !(keys(input, "expected_version,gross,net") && isGallons(input.gross) && isGallons(input.net, 1))) return invalid();
  try {
    const result = await changeFuelLedgerDelivery(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, deliveryId: ctx.deliveryId,
      expectedVersion: Number(input.expected_version), gross: cancel ? null : Number(input.gross), net: cancel ? null : Number(input.net), cancel });
    await checkMonths(ctx.sessionId, ctx.locationId, result.business_date);
    return success(result);
  } catch (e) { return refused(e); }
}

/** POST an invoice photo to a delivery (owner or manager): { evidence_id, kind? } — kind "delivery" (default) or "cost". */
export async function fuelLedgerPhotoPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || ctx.deliveryId === undefined || !(keys(input, "evidence_id") || keys(input, "evidence_id,kind"))
    || typeof input.evidence_id !== "string" || uuidString(input.evidence_id) === null
    || !(input.kind === undefined || input.kind === "delivery" || input.kind === "cost")) return invalid();
  const kind = input.kind === "cost" ? "cost" : "delivery";
  try { return success(await addFuelLedgerPhoto(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, deliveryId: ctx.deliveryId, evidenceId: input.evidence_id, kind }), 201); }
  catch (e) { return refused(e); }
}

/** DELETE an invoice photo from its delivery (owner or manager); the last photo of a delivery stays. */
export async function fuelLedgerPhotoDELETE(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  if (ctx.photoId === undefined || new URL(request.url).searchParams.size !== 0) return invalid();
  try { return success(await removeFuelLedgerPhoto(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, photoId: ctx.photoId })); }
  catch (e) { return refused(e); }
}

/** GET old delivery photos the owner still has to check (migration 203, SEC209-04). Owner and partner only. */
export async function fuelPhotoReviewGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  if (new URL(request.url).searchParams.size !== 0) return invalid();
  try { return success(await readFuelPhotoReview(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId })); }
  catch (e) { return refused(e); }
}

/** POST { kind: "cost" | "delivery" }: the owner's decision for one old photo. */
export async function fuelPhotoReviewPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || ctx.photoId === undefined || !keys(input, "kind") || !(input.kind === "cost" || input.kind === "delivery")) return invalid();
  try { return success(await decideFuelPhotoReview(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, photoId: ctx.photoId, kind: input.kind })); }
  catch (e) { return refused(e); }
}

const EDIT_COLUMN = { opening: "a", delivered: "b", sold: "c", closing: "e" } as const;

/** POST table edits (owner or manager): { product, changes: [{business_date, field, value}] }. The value each edit replaces is kept for the red cells. */

export async function fuelLedgerTablePOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request), changes = input?.changes;
  if (input === null || !keys(input, "changes,product") || !isProduct(input.product) || !Array.isArray(changes) || changes.length < 1 || changes.length > 200
    || !changes.every((item) => record(item) && keys(item, "business_date,field,value") && isDate(item.business_date)
      && ["opening", "delivered", "sold", "closing", "water"].includes(String(item.field)) && isGallonsOrNull(item.value))) return invalid();
  try {
    const typed = changes as { business_date: string; field: "opening" | "delivered" | "sold" | "closing" | "water"; value: number | null }[];
    // What each cell showed before the change (calculated here, never taken from the browser).
    const through = [...typed.map((item) => item.business_date)].sort().pop() ?? "";
    const before = await readFuelLedger(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, throughDate: through });
    const months = new Map<string, ReturnType<typeof ledgerMonth>>();
    const withOriginal = typed.map((item) => {
      if (item.field === "water") return item;
      const month = monthOf(item.business_date);
      const result = months.get(month) ?? ledgerMonth(before, input.product as FuelProduct, month);
      months.set(month, result);
      // A cell already typed over keeps the value it had before the first change.
      const earlier = before.edits.find((edit) => edit.business_date === item.business_date && edit.product === input.product && edit.field === item.field);
      const original = earlier !== undefined ? earlier.original : result.rows.find((row) => row.date === item.business_date)?.[EDIT_COLUMN[item.field]] ?? null;
      return { ...item, original };
    });
    const result = await editFuelLedgerTable(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId, product: input.product, changes: withOriginal });
    await checkMonths(ctx.sessionId, ctx.locationId, [...typed.map((item) => item.business_date)].sort()[0] ?? "");
    return success(result);
  } catch (e) { return refused(e); }
}

/** POST the month's explanation (owner or manager): { month: YYYY-MM, product, explanation } */
export async function fuelLedgerExplanationPOST(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || !keys(input, "explanation,month,product") || !isMonth(input.month) || !isProduct(input.product)
    || typeof input.explanation !== "string" || input.explanation.length > 4000) return invalid();
  try {
    return success(await saveFuelLedgerExplanation(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId,
      month: `${input.month}-01`, product: input.product, explanation: input.explanation }));
  } catch (e) { return refused(e); }
}

/** GET ?month=YYYY-MM&product=regular&format=pdf|csv: the month's reconciliation as a file. */
export async function fuelLedgerExportGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, month = query.get("month"), product = query.get("product"), format = query.get("format");
  if ([...query.keys()].some((key) => !["month", "product", "format"].includes(key)) || !isMonth(month) || !isProduct(product)
    || (format !== "pdf" && format !== "csv")) return invalid();
  // Audit PERF-EXPORT-01 / PERF-HISTORY-01: the month (from the day before it) inside the export budget.
  const read = () => readFuelLedgerSummary(policyPool(), { sessionId: ctx.sessionId, locationId: ctx.locationId,
    fromDate: addDays(`${month}-01`, -1), throughDate: lastDay(month) });
  let data: FuelLedgerData;
  try { data = await read(); } catch (e) { return refused(e); }
  const revalidate = async () => {
    const fresh = await authenticatedContext(request.headers);
    if (fresh === null || fresh.session.session.id !== ctx.sessionId || fresh.policy.tenantId !== ctx.tenantId || fresh.policy.supportGrantId !== undefined) return false;
    await read(); return true;
  };
  if(ctx.tenantId===undefined)return failure({code:"BM404"});
  return withCustomerExportBudget(policyPool(), { sessionId: ctx.sessionId,actorId: ctx.userId,expectedTenantId: ctx.tenantId,revalidate }, request.signal, async (budgetSignal, localPersonKey) => {
  try { return await withExportBudget(localPersonKey, budgetSignal, async () => {
    const result = ledgerMonth(data, product, month);
    const explanation = data.months.find((item) => item.month.startsWith(month) && item.product === product)?.explanation ?? "";
    const name = `fuel-${product}-${month}.${format}`;
    const file = format === "csv" ? renderFuelLedgerCsv(data.facility, result, explanation) : await renderFuelLedgerPdf(data.facility, result, explanation);
    // Fuel inventory downloads retain their canonical Fuel read/field scope;
    // do not substitute the separate financial-report permission model.
    if (!(await revalidate())) return failure({ code: "BM404" });
    checkCancelled(budgetSignal);
    return new Response(new Uint8Array(file), { headers: {
      "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/pdf",
      "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store, private", "x-content-type-options": "nosniff"
    } });
  }); } catch (e) { return exportRefusedResponse(e) ?? refused(e); }
  });
}

/** Settings → Fuel (owner, 19 Nov 2026; migration 168): how this station earns from gas. */
export async function fuelEarningsGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  if (new URL(request.url).searchParams.size !== 0) return invalid();
  try { return success(await readFuelEarnings(policyPool(), ctx.sessionId, ctx.locationId)); }
  catch (e) { return refused(e); }
}

/** PUT { model, model_starts_on: "YYYY-MM-01" | null, rates: [{ product, rate_e4 }], rates_start_on: date | null } */
export async function fuelEarningsPUT(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  const rates = input?.rates;
  if (input === null || !keys(input, "model,model_starts_on,rates,rates_start_on") || !["buy_sell", "commission"].includes(String(input.model))
    || !(input.model_starts_on === null || isDate(input.model_starts_on)) || !(input.rates_start_on === null || isDate(input.rates_start_on))
    || !Array.isArray(rates) || rates.length > 4 || !rates.every((item) => record(item) && keys(item, "product,rate_e4") && isProduct(item.product)
      && typeof item.rate_e4 === "number" && Number.isInteger(item.rate_e4) && item.rate_e4 >= 0 && item.rate_e4 <= 99_999)
    || new Set(rates.map((item) => (item as { product: string }).product)).size !== rates.length) return invalid();
  try {
    return success(await saveFuelEarnings(policyPool(), ctx.sessionId, ctx.locationId, {
      model: input.model as "buy_sell" | "commission", model_starts_on: input.model_starts_on as string | null,
      rates: rates as { product: FuelProduct; rate_e4: number }[], rates_start_on: input.rates_start_on as string | null }));
  } catch (e) { return refused(e); }
}

/** GET ?from&through: each delivery record's cost at a buy-and-sell station ("Cost missing"). Migration 169. */
export async function fuelInvoicesGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const query = new URL(request.url).searchParams, from = query.get("from"), through = query.get("through");
  if ([...query.keys()].some((key) => key !== "from" && key !== "through") || !isDate(from) || !isDate(through)) return invalid();
  try { return success(await listFuelInvoices(policyPool(), ctx.sessionId, ctx.locationId, from, through)); }
  catch (e) { return refused(e); }
}

/** GET one delivery invoice (owner, partner or a manager of the station). */
export async function fuelInvoiceGET(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  if (new URL(request.url).searchParams.size !== 0 || ctx.recordId === undefined) return invalid();
  try { return success(await readFuelInvoice(policyPool(), ctx.sessionId, ctx.locationId, ctx.recordId)); }
  catch (e) { return refused(e); }
}

const whole = (value: unknown, max: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
const optionalWhole = (value: unknown, max: number) => value === undefined || value === null || whole(value, max);
function invoiceLine(value: unknown): FuelInvoiceLine | null {
  if (!record(value) || !["fuel", "tax"].includes(String(value.kind))) return null;
  const allowed = new Set(["kind", "product", "label", "gallons_e3", "price_e6", "amount_cents"]);
  if (Object.keys(value).some((key) => !allowed.has(key)) || !whole(value.amount_cents, 100_000_000_000)
    || !optionalWhole(value.gallons_e3, 100_000_000_000) || !optionalWhole(value.price_e6, 100_000_000_000)) return null;
  if (value.kind === "fuel" && !isProduct(value.product)) return null;
  if (value.kind === "tax" && (typeof value.label !== "string" || value.label.trim().length < 1 || value.label.length > 80)) return null;
  return value as unknown as FuelInvoiceLine;
}

/** PUT { expected_version, supplier, invoice_number, due_date, lines, total_cents, note }: save the invoice cost. */
export async function fuelInvoicePUT(request: Request, { params }: Params) {
  const ctx = await context(request, params); if (ctx instanceof Response) return ctx;
  const input = await body(request);
  if (input === null || ctx.recordId === undefined || !keys(input, "due_date,expected_version,invoice_number,lines,note,supplier,total_cents")
    || !Number.isSafeInteger(input.expected_version) || typeof input.supplier !== "string" || input.supplier.length > 120
    || typeof input.invoice_number !== "string" || input.invoice_number.length > 60 || !(input.due_date === null || isDate(input.due_date))
    || typeof input.note !== "string" || input.note.length > 2000 || !whole(input.total_cents, 100_000_000_000)
    || !Array.isArray(input.lines) || input.lines.length > 30) return invalid();
  const lines = input.lines.map(invoiceLine);
  if (lines.some((line) => line === null)) return invalid();
  try {
    return success(await saveFuelInvoice(policyPool(), ctx.sessionId, ctx.locationId, ctx.recordId, {
      expected_version: Number(input.expected_version), supplier: input.supplier, invoice_number: input.invoice_number,
      due_date: input.due_date as string | null, lines: lines as FuelInvoiceLine[], total_cents: Number(input.total_cents), note: input.note }));
  } catch (e) { return refused(e); }
}
