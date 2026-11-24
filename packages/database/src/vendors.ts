import { normalizePermanentVendorName } from "@bm/domain";
import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/**
 * The Vendors page (owner, 14 Nov 2026): one list of vendors for the whole business, what was paid to each in a
 * period, and add / rename / link / archive / delete. Migration 140.
 */
export interface VendorLocation { readonly id: string; readonly name: string }
export interface VendorRow {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly archived: boolean;
  readonly locations: readonly VendorLocation[];
  readonly other_locations: boolean;
  readonly paid_cents: number;
  readonly payouts: number;
  readonly cash_cents: number;
  readonly check_cents: number;
  readonly last_paid: string | null;
  readonly can_change: boolean;
  readonly can_delete: boolean;
}
export interface VendorOtherRow {
  readonly name: string;
  readonly paid_cents: number;
  readonly payouts: number;
  readonly cash_cents: number;
  readonly check_cents: number;
  readonly last_paid: string | null;
  readonly locations: readonly VendorLocation[];
}
export interface VendorTotals { readonly paid_cents: number; readonly payouts: number; readonly cash_cents: number; readonly check_cents: number }
export interface VendorDirectory {
  readonly owner: boolean;
  readonly locations: readonly (VendorLocation & { readonly can_manage: boolean })[];
  readonly from: string;
  readonly through: string;
  readonly vendors: readonly VendorRow[];
  readonly others: readonly VendorOtherRow[];
  readonly totals: VendorTotals;
}
export interface VendorPayoutsRead {
  readonly name: string;
  readonly from: string;
  readonly through: string;
  readonly payouts: readonly {
    readonly record_id: string; readonly date: string; readonly location_id: string; readonly location_name: string;
    readonly method: "Cash" | "Check"; readonly check_number: string | null; readonly invoice_number: string | null; readonly amount_cents: number;
  }[];
  readonly truncated: boolean;
  readonly by_location: readonly { readonly location_id: string; readonly location_name: string; readonly amount_cents: number }[];
  readonly totals: { readonly amount_cents: number; readonly payouts: number };
}
export interface VendorSummary { readonly id: string; readonly name: string; readonly version: number; readonly archived: boolean; readonly location_ids: readonly string[] }
export type VendorSaveResult =
  | { readonly status: "created" | "linked" | "saved" | "exists" | "archived"; readonly vendor: VendorSummary };

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Vendors unavailable.");
    return row as T;
  });
}

export const readVendorDirectory = (pool: DatabasePool, input: {
  sessionId: string; locationId: string | null; from: string; through: string; showArchived: boolean;
}) => call<VendorDirectory>(pool, "SELECT bm.vendor_directory($1,$2,$3::date,$4::date,$5) AS result",
  [input.sessionId, input.locationId, input.from, input.through, input.showArchived]);

export const readVendorPayouts = (pool: DatabasePool, input: {
  sessionId: string; vendorId: string | null; otherName: string | null; locationId: string | null; from: string; through: string;
}) => call<VendorPayoutsRead>(pool, "SELECT bm.vendor_payouts_read($1,$2,$3,$4,$5::date,$6::date) AS result",
  [input.sessionId, input.vendorId, input.otherName, input.locationId, input.from, input.through]);

/** Add a vendor (vendorId null), add an existing vendor by name to more locations (joinExisting), or edit one. */
export function saveVendor(pool: DatabasePool, input: {
  sessionId: string; vendorId: string | null; name: string; locationIds: readonly string[]; joinExisting: boolean; key: string;
}): Promise<VendorSaveResult> {
  const identity = normalizePermanentVendorName(input.name);
  return call<VendorSaveResult>(pool, "SELECT bm.vendor_save($1,$2,$3,$4,$5::uuid[],$6,$7) AS result",
    [input.sessionId, input.vendorId, identity.displayName, identity.normalizedName, [...input.locationIds], input.joinExisting, input.key]);
}

export const archiveVendor = (pool: DatabasePool, input: { sessionId: string; vendorId: string; archive: boolean }) =>
  call<{ status: string; vendor: VendorSummary }>(pool, "SELECT bm.vendor_archive($1,$2,$3) AS result", [input.sessionId, input.vendorId, input.archive]);

export const deleteVendor = (pool: DatabasePool, input: { sessionId: string; vendorId: string }) =>
  call<{ status: string }>(pool, "SELECT bm.vendor_delete($1,$2) AS result", [input.sessionId, input.vendorId]);

/** Home's money-out box in one read (migration 181): today by cash and check, this month, last month, top 3 payees. */
export interface LandingMoneyOut {
  readonly today_cents: number; readonly today_cash_cents: number; readonly today_check_cents: number;
  readonly month_cents: number; readonly last_month_cents: number; readonly top: readonly { readonly name: string; readonly cents: number }[];
}
export const readLandingMoneyOut = (pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string; readonly date: string }) =>
  call<LandingMoneyOut>(pool, "SELECT bm.landing_money_out($1,$2,$3::date) AS result", [input.sessionId, input.locationId, input.date]);
