import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/** Fuel ledger (owner, 13 Nov 2026): settings, starting inventory, deliveries, daily entries and the monthly table. */
export type FuelProduct = "regular" | "premium" | "diesel" | "mid";
export type MidMode = "none" | "split" | "tank";

export interface FuelLedgerData {
  readonly facility: string;
  readonly today: string;
  readonly can_enter: boolean;
  readonly can_manage: boolean;
  readonly role: string;
  readonly settings: {
    readonly version: number;
    readonly diesel_enabled: boolean;
    readonly mid_mode: MidMode;
    readonly capacities: Readonly<Record<FuelProduct, number | null>>;
  };
  readonly tank_products: readonly FuelProduct[];
  readonly sold_products: readonly FuelProduct[];
  readonly starts: readonly { readonly product: FuelProduct; readonly start_date: string; readonly opening: number }[];
  readonly days: readonly FuelLedgerDayRow[];
  readonly deliveries: readonly FuelLedgerDelivery[];
  readonly months: readonly { readonly id: string; readonly month: string; readonly product: FuelProduct; readonly explanation: string; readonly version: number }[];
  /** Invoice photos of the deliveries (migration 137): one entry per photo; photos belong to a delivery record. */
  readonly photos: readonly FuelLedgerPhoto[];
  /** Table cells an owner or manager typed over, while that value is still in force. */
  readonly edits: readonly FuelLedgerEdit[];
}

export interface FuelLedgerPhoto {
  readonly id: string;
  readonly record_id: string;
  readonly evidence_id: string;
  /** "delivery" (everyone who may view Fuel) or "cost" (sent only to owners, partners and managers). */
  readonly kind?: "delivery" | "cost";
  readonly added_by: string;
  readonly added_at: string;
}

export interface FuelLedgerEdit {
  readonly business_date: string;
  readonly product: FuelProduct;
  readonly field: "opening" | "delivered" | "sold" | "closing";
  readonly original: number | null;
  readonly value: number;
  readonly edited_by: string;
  readonly edited_at: string;
}

export interface FuelLedgerDayRow {
  readonly business_date: string;
  readonly product: FuelProduct;
  readonly sold: number | null;
  readonly closing: number | null;
  readonly water: number | null;
  readonly opening_override: number | null;
  readonly delivered_override: number | null;
  readonly sold_override: number | null;
  readonly version: number;
  readonly updated_by: string;
  readonly updated_at: string;
}

export interface FuelLedgerDelivery {
  readonly id: string;
  readonly business_date: string;
  readonly product: FuelProduct;
  readonly gross: number;
  readonly net: number;
  readonly record_id: string | null;
  readonly version: number;
  readonly created_by: string;
  readonly created_at: string;
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === undefined) throw new Error("Fuel ledger unavailable.");
    return row as T;
  });
}

export const readFuelLedger = (pool: DatabasePool, input: { sessionId: string; locationId: string; throughDate: string }) =>
  call<FuelLedgerData>(pool, "SELECT bm.fuel_ledger_read($1,$2,$3::date) AS result", [input.sessionId, input.locationId, input.throughDate]);

/**
 * Home and the sales chart (audit PERF-HISTORY-01, migration 204): the same shape as readFuelLedger, from `fromDate`
 * through `throughDate` only, without photos or typed-over cells. Pass the day before the first month you need: the
 * ledger chain only looks one day back, so every result from that month on matches the full read.
 */
export const readFuelLedgerSummary = (pool: DatabasePool, input: { sessionId: string; locationId: string; fromDate: string; throughDate: string }) =>
  call<FuelLedgerData>(pool, "SELECT bm.fuel_ledger_summary($1,$2,$3::date,$4::date) AS result", [input.sessionId, input.locationId, input.fromDate, input.throughDate]);

/** Old delivery photos the owner still has to check (migration 203, audit SEC209-04). */
export interface FuelPhotoReviewItem { readonly id: string; readonly evidence_id: string; readonly kind: "delivery" | "cost"; readonly added_by: string; readonly added_at: string; readonly delivery_date: string | null }
export const readFuelPhotoReview = (pool: DatabasePool, input: { sessionId: string; locationId: string }) =>
  call<{ items: readonly FuelPhotoReviewItem[] }>(pool, "SELECT bm.fuel_photo_review_list($1,$2) AS result", [input.sessionId, input.locationId]);
export const decideFuelPhotoReview = (pool: DatabasePool, input: { sessionId: string; locationId: string; photoId: string; kind: "delivery" | "cost" }) =>
  call<{ status: "saved"; kind: string }>(pool, "SELECT bm.fuel_photo_review_decide($1,$2,$3,$4) AS result", [input.sessionId, input.locationId, input.photoId, input.kind]);

export const saveFuelLedgerSettings = (pool: DatabasePool, input: {
  sessionId: string; locationId: string; expectedVersion: number; dieselEnabled: boolean; midMode: MidMode;
  capacities: Readonly<Record<FuelProduct, number | null>>;
}) => call<{ version: number }>(pool, "SELECT bm.fuel_ledger_save_settings($1,$2,$3,$4,$5,$6::jsonb) AS result",
  [input.sessionId, input.locationId, input.expectedVersion, input.dieselEnabled, input.midMode, JSON.stringify(input.capacities)]);

/** Owner only: move the start of the fuel table (migration 147). Earlier days stay saved but sit outside the table. */
export const changeFuelLedgerStart = (pool: DatabasePool, input: {
  sessionId: string; locationId: string; starts: readonly { product: FuelProduct; start_date: string; opening: number }[];
}) => call<{ status: string }>(pool, "SELECT bm.fuel_ledger_change_start($1,$2,$3::jsonb) AS result",
  [input.sessionId, input.locationId, JSON.stringify(input.starts)]);

export const setFuelLedgerStart = (pool: DatabasePool, input: {
  sessionId: string; locationId: string; starts: readonly { product: FuelProduct; start_date: string; opening: number }[];
}) => call<{ status: string }>(pool, "SELECT bm.fuel_ledger_set_start($1,$2,$3::jsonb) AS result",
  [input.sessionId, input.locationId, JSON.stringify(input.starts)]);

export const saveFuelLedgerDay = (pool: DatabasePool, input: {
  sessionId: string; locationId: string; businessDate: string;
  entries: readonly { product: FuelProduct; field: "sold" | "closing"; value: number | null }[];
}) => call<{ status: string }>(pool, "SELECT bm.fuel_ledger_save_day($1,$2,$3::date,$4::jsonb) AS result",
  [input.sessionId, input.locationId, input.businessDate, JSON.stringify(input.entries)]);

export const recordFuelLedgerDelivery = (pool: DatabasePool, input: {
  sessionId: string; locationId: string; businessDate: string; items: readonly { product: FuelProduct; gross: number; net: number }[];
  /** Evidence ids of 1 to 10 invoice photos the person uploaded for this location. */
  photos: readonly string[];
}) => call<{ status: string; ids: string[]; record_id: string }>(pool, "SELECT bm.fuel_ledger_record_delivery($1,$2,$3::date,$4::jsonb,$5::uuid[]) AS result",
  [input.sessionId, input.locationId, input.businessDate, JSON.stringify(input.items), [...input.photos]]);

/** kind "delivery" (default): the delivery invoice everyone with Fuel sees; "cost": the priced invoice, owners/partners/managers only. */
export const addFuelLedgerPhoto = (pool: DatabasePool, input: { sessionId: string; locationId: string; deliveryId: string; evidenceId: string; kind?: "delivery" | "cost" }) =>
  call<{ status: string; record_id: string }>(pool, "SELECT bm.fuel_ledger_add_photo($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.locationId, input.deliveryId, input.evidenceId, input.kind ?? "delivery"]);

export const removeFuelLedgerPhoto = (pool: DatabasePool, input: { sessionId: string; locationId: string; photoId: string }) =>
  call<{ status: string }>(pool, "SELECT bm.fuel_ledger_remove_photo($1,$2,$3) AS result", [input.sessionId, input.locationId, input.photoId]);

export const changeFuelLedgerDelivery = (pool: DatabasePool, input: {
  sessionId: string; locationId: string; deliveryId: string; expectedVersion: number; gross: number | null; net: number | null; cancel: boolean;
}) => call<{ status: string; version: number; business_date: string }>(pool, "SELECT bm.fuel_ledger_change_delivery($1,$2,$3,$4,$5,$6,$7) AS result",
  [input.sessionId, input.locationId, input.deliveryId, input.expectedVersion, input.gross, input.net, input.cancel]);

export const editFuelLedgerTable = (pool: DatabasePool, input: {
  sessionId: string; locationId: string; product: FuelProduct;
  /** `original` is the calculated value the change replaces; it is kept so the page can show what was changed. */
  changes: readonly { business_date: string; field: "opening" | "delivered" | "sold" | "closing" | "water"; value: number | null; original?: number | null }[];
}) => call<{ status: string }>(pool, "SELECT bm.fuel_ledger_edit_table($1,$2,$3,$4::jsonb) AS result",
  [input.sessionId, input.locationId, input.product, JSON.stringify(input.changes)]);

export const saveFuelLedgerExplanation = (pool: DatabasePool, input: {
  sessionId: string; locationId: string; month: string; product: FuelProduct; explanation: string;
}) => call<{ status: string }>(pool, "SELECT bm.fuel_ledger_save_explanation($1,$2,$3::date,$4,$5) AS result",
  [input.sessionId, input.locationId, input.month, input.product, input.explanation]);

export async function raiseFuelLedgerAlert(pool: DatabasePool, input: {
  sessionId: string; locationId: string; month: string; product: FuelProduct; reason: "variance" | "shortage_run";
}): Promise<void> {
  await withApplicationTransaction(pool, async (client) => {
    await client.query("SELECT bm.fuel_ledger_alert($1,$2,$3::date,$4,$5)", [input.sessionId, input.locationId, input.month, input.product, input.reason]);
  });
}
