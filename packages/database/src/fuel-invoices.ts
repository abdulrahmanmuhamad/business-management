import type { DatabasePool } from "./pool.js";
import { withApplicationTransaction, withWorkerTransaction } from "./pool.js";
import type { FuelProduct } from "./fuel-ledger.js";

/**
 * Delivery invoice cost (owner, 19 Nov 2026; migration 169). At a buy-and-sell station each delivery record gets an
 * invoice: supplier, number, due date, fuel and tax lines and the total. The worker reads the photos; a manager or the
 * owner fixes and saves. Numbers are whole integers: gallons × 1,000, price × 1,000,000, amounts in cents.
 */
export interface FuelInvoiceLine {
  readonly kind: "fuel" | "tax";
  readonly product?: FuelProduct;
  readonly label?: string;
  readonly gallons_e3?: number | null;
  readonly price_e6?: number | null;
  readonly amount_cents: number;
}
export interface FuelInvoiceReading {
  readonly supplier: string | null; readonly invoice_number: string | null; readonly due_date: string | null;
  readonly total_cents: number | null; readonly lines: readonly FuelInvoiceLine[];
}
export interface FuelInvoicePage {
  readonly record_id: string;
  readonly location_name: string;
  readonly business_date: string;
  readonly model: "buy_sell" | "commission";
  readonly can_manage: boolean;
  readonly closed: boolean;
  /** The open reopening of that closed month, if any (migration 187). */
  readonly reopened?: { readonly ends_at: string; readonly managers_may_fix: boolean } | null;
  /** Whether this person may fix the closed month now (owner or partner; a manager when the reopening allows it). */
  readonly can_fix_closed?: boolean;
  readonly deliveries: readonly { readonly id: string; readonly product: FuelProduct; readonly gross: number; readonly net: number }[];
  /** kind "delivery": taken when the truck came (everyone with Fuel sees it); "cost": the priced invoice (owners, partners, managers). */
  readonly photos: readonly { readonly id: string; readonly evidence_id: string; readonly kind?: "delivery" | "cost"; readonly added_by?: string | null }[];
  readonly invoice: {
    readonly cost_state: "missing" | "saved"; readonly supplier: string | null; readonly invoice_number: string | null; readonly due_date: string | null;
    readonly lines: readonly FuelInvoiceLine[]; readonly total_cents: number | null; readonly note: string;
    readonly read_state: "none" | "reading" | "read" | "unreadable"; readonly read: FuelInvoiceReading | null;
    readonly version: number; readonly saved_by: string | null; readonly saved_at: string | null;
  } | null;
}
export interface FuelInvoiceSave {
  readonly expected_version: number; readonly supplier: string; readonly invoice_number: string; readonly due_date: string | null;
  readonly lines: readonly FuelInvoiceLine[]; readonly total_cents: number; readonly note: string;
}
export interface FuelInvoiceList {
  readonly can_manage: boolean;
  readonly items: readonly { readonly record_id: string; readonly business_date: string; readonly cost_state: "missing" | "saved"; readonly total_cents: number | null; readonly read_state: string }[];
}

async function app<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const row = (await client.query<{ result: T | null }>(sql, [...values])).rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Fuel invoice unavailable.");
    return row;
  });
}
async function worker<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withWorkerTransaction(pool, async (client) => {
    const row = (await client.query<{ result: T | null }>(sql, [...values])).rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Fuel invoice reading unavailable.");
    return row;
  });
}
export const readFuelInvoice = (pool: DatabasePool, sessionId: string, locationId: string, recordId: string) =>
  app<FuelInvoicePage>(pool, "SELECT bm.fuel_invoice_read($1::uuid,$2::uuid,$3::uuid) AS result", [sessionId, locationId, recordId]);
export const saveFuelInvoice = (pool: DatabasePool, sessionId: string, locationId: string, recordId: string, input: FuelInvoiceSave) =>
  app<FuelInvoicePage>(pool, "SELECT bm.fuel_invoice_save($1::uuid,$2::uuid,$3::uuid,$4::jsonb) AS result", [sessionId, locationId, recordId, JSON.stringify(input)]);
export const listFuelInvoices = (pool: DatabasePool, sessionId: string, locationId: string, from: string, through: string) =>
  app<FuelInvoiceList>(pool, "SELECT bm.fuel_invoice_list($1::uuid,$2::uuid,$3::date,$4::date) AS result", [sessionId, locationId, from, through]);

export type FuelInvoiceClaim =
  | { readonly status: "idle" }
  | { readonly status: "claimed"; readonly record_id: string; readonly tenant_id: string; readonly token: string; readonly products: readonly FuelProduct[];
      readonly photos: readonly { readonly evidence_id: string; readonly evidence_version: number; readonly storage_key: string; readonly media_type: string;
        readonly checksum_sha256: string; readonly byte_size: string; readonly provider_object_version: string | null }[] };
export type FuelInvoiceAnswer = ({ readonly ok: true } & FuelInvoiceReading) | { readonly ok: false };
export const claimFuelInvoiceReading = (pool: DatabasePool, leaseSeconds = 90) =>
  worker<FuelInvoiceClaim>(pool, "SELECT bm.fuel_invoice_read_claim($1) AS result", [leaseSeconds]);
export const settleFuelInvoiceReading = (pool: DatabasePool, recordId: string, token: string, answer: FuelInvoiceAnswer) =>
  worker<{ readonly status: string }>(pool, "SELECT bm.fuel_invoice_read_settle($1,$2,$3::jsonb) AS result", [recordId, token, JSON.stringify(answer)]);
export const failFuelInvoiceReading = (pool: DatabasePool, recordId: string, token: string) =>
  worker<{ readonly status: string }>(pool, "SELECT bm.fuel_invoice_read_fail($1,$2) AS result", [recordId, token]);
