import type { DatabasePool } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";
import type { AccountantArea } from "./accountant.js";
import type { FuelProduct } from "./fuel-ledger.js";

/**
 * The accountant's pages (migration 170): one read per page, limited to the places and areas the owner allowed.
 * A place is "all", "llc:<id>" or "loc:<id>". Money is in cents; gallons are whole gallons.
 */
export type AccountantPlace = string;
export type FuelModel = "buy_sell" | "commission";
export type DayStatus = "counted" | "waiting" | "missing" | "later" | "before";

export interface AccountantLocationRef { readonly id: string; readonly name: string; readonly llc: string }

export interface AccountantChangeItem {
  readonly id: string; readonly location_id: string; readonly location: string; readonly month: string; readonly business_date: string;
  readonly area: string; readonly record_type: string; readonly record_id: string | null; readonly operation: "INSERT" | "UPDATE" | "DELETE";
  readonly changed_at: string; readonly when: string; readonly who: string; readonly why: string | null;
  readonly label: string; readonly before: string; readonly after: string; readonly effect: string | null; readonly seen: boolean;
}

export interface AccountantLocationSummary {
  readonly models?: readonly FuelModel[];
  readonly sales?: { readonly inside: number; readonly gas: number; readonly taxes: number; readonly commission: number;
    readonly counted: number; readonly incomplete: number; readonly missing_days: readonly string[] };
  readonly gallons?: Partial<Record<FuelProduct, number>>;
  readonly fuel?: { readonly bought: number; readonly fuel: number; readonly taxes: number; readonly deliveries: number; readonly missing: number };
  readonly payouts?: { readonly vendors: number; readonly pay: number; readonly owner: number; readonly count: number };
  readonly ebt?: number;
  readonly cash?: { readonly safe_drops: number; readonly pnc_drops: number; readonly short_over: number; readonly transfers: number };
}

export interface AccountantSummary {
  readonly from: string; readonly through: string; readonly areas: readonly AccountantArea[];
  readonly locations: readonly AccountantLocationRef[];
  readonly by_location: Readonly<Record<string, AccountantLocationSummary>>;
  readonly month: null | {
    readonly month: string; readonly closed: boolean; readonly closes_at: string; readonly started: boolean;
    readonly downloaded_at: string | null; readonly timezone: string; readonly after_download: readonly AccountantChangeItem[];
  };
}

export interface AccountantSalesDay {
  readonly location_id: string; readonly date: string; readonly model: FuelModel; readonly status: DayStatus;
  readonly inside: number | null; readonly gas: number | null; readonly taxes: number | null; readonly commission: number | null;
}
export interface AccountantSales { readonly from: string; readonly through: string; readonly locations: readonly AccountantLocationRef[]; readonly days: readonly AccountantSalesDay[] }

export interface AccountantInvoiceLine {
  readonly kind: "fuel" | "tax"; readonly product?: FuelProduct; readonly label?: string;
  readonly gallons_e3?: number; readonly price_e6?: number; readonly amount_cents: number;
}
export interface AccountantDelivery {
  readonly location_id: string; readonly record_id: string; readonly date: string; readonly cost: "saved" | "missing";
  readonly gallons: Partial<Record<FuelProduct, number>>; readonly supplier: string | null; readonly invoice_number: string | null;
  readonly due_date: string | null; readonly total_cents: number | null; readonly fuel_cents: number | null; readonly tax_cents: number | null;
  readonly lines: readonly AccountantInvoiceLine[] | null; readonly note: string | null; readonly photos: readonly string[];
}
export interface AccountantFuelStation {
  readonly location_id: string; readonly models: readonly FuelModel[]; readonly gallons: Partial<Record<FuelProduct, number>>;
  readonly buy_sell_gallons: number; readonly gas_sales: number | null;
  readonly commission: readonly { readonly product: FuelProduct; readonly rate_e4: number | null; readonly gallons: number; readonly cents: number | null;
    readonly first_day: string; readonly last_day: string }[];
}
export interface AccountantFuel {
  readonly from: string; readonly through: string; readonly locations: readonly AccountantLocationRef[];
  readonly sales_allowed: boolean; readonly photos_allowed: boolean;
  readonly stations: readonly AccountantFuelStation[]; readonly deliveries: readonly AccountantDelivery[];
}

export interface AccountantPayout {
  readonly record_id: string; readonly location_id: string; readonly date: string; readonly purpose: "Vendor" | "Payroll" | "Owner Expense";
  readonly method: "Cash" | "Check"; readonly amount_cents: number; readonly vendor_id: string | null; readonly paid_to: string; readonly other: boolean;
  readonly invoice_number: string | null; readonly check_number: string | null; readonly note: string | null; readonly recorded_by: string | null;
  readonly photos: readonly string[]; readonly change: AccountantChangeItem | null;
}
export interface AccountantPayouts {
  readonly from: string; readonly through: string; readonly locations: readonly AccountantLocationRef[]; readonly photos_allowed: boolean;
  readonly year: number; readonly items: readonly AccountantPayout[];
  readonly vendors_year: readonly { readonly name: string; readonly other: boolean; readonly cents: number; readonly payouts: number }[];
}

export interface AccountantChanges { readonly all: number; readonly unseen: number; readonly items: readonly AccountantChangeItem[] }

export type AccountantFile = "month" | "summary" | "sales" | "fuel" | "payouts" | "vendors";

export interface AccountantPhoto {
  readonly tenant_id: string; readonly id: string; readonly status: string; readonly object_version: number | null;
  readonly filename: string | null; readonly media_type: string | null; readonly byte_size: string | null; readonly sha256: string | null;
  readonly storage_provider: string | null; readonly storage_key: string | null; readonly provider_object_version: string | null;
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const query = await client.query<{ value: T }>(sql, [...values]);
    return query.rows[0]?.value as T;
  });
}

interface PeriodInput { readonly sessionId: string; readonly place: AccountantPlace; readonly from: string; readonly through: string }

export const readAccountantSummary = (pool: DatabasePool, i: PeriodInput): Promise<AccountantSummary> =>
  call(pool, "SELECT bm.accountant_summary($1::uuid,$2::text,$3::date,$4::date) AS value", [i.sessionId, i.place, i.from, i.through]);
export const readAccountantSales = (pool: DatabasePool, i: PeriodInput): Promise<AccountantSales> =>
  call(pool, "SELECT bm.accountant_sales($1::uuid,$2::text,$3::date,$4::date) AS value", [i.sessionId, i.place, i.from, i.through]);
export const readAccountantFuel = (pool: DatabasePool, i: PeriodInput): Promise<AccountantFuel> =>
  call(pool, "SELECT bm.accountant_fuel($1::uuid,$2::text,$3::date,$4::date) AS value", [i.sessionId, i.place, i.from, i.through]);
export const readAccountantPayouts = (pool: DatabasePool, i: PeriodInput): Promise<AccountantPayouts> =>
  call(pool, "SELECT bm.accountant_payouts($1::uuid,$2::text,$3::date,$4::date) AS value", [i.sessionId, i.place, i.from, i.through]);

export const readAccountantChangeList = (pool: DatabasePool, sessionId: string, unseen: boolean): Promise<AccountantChanges> =>
  call(pool, "SELECT bm.accountant_changes_list($1::uuid,$2::boolean) AS value", [sessionId, unseen]);
export const readAccountantUnseen = (pool: DatabasePool, sessionId: string): Promise<number> =>
  call(pool, "SELECT bm.accountant_unseen($1::uuid) AS value", [sessionId]);
export const markAccountantChangesSeen = (pool: DatabasePool, sessionId: string, ids: readonly string[]): Promise<{ readonly marked: number }> =>
  call(pool, "SELECT bm.accountant_changes_seen($1::uuid,$2::uuid[]) AS value", [sessionId, [...ids]]);

export async function noteAccountantDownload(pool: DatabasePool, i: PeriodInput & { readonly file: AccountantFile; readonly label: string }): Promise<void> {
  await withApplicationTransaction(pool, async (client) => {
    await client.query("SELECT bm.accountant_download_noted($1::uuid,$2::text,$3::text,$4::date,$5::date,$6::text)",
      [i.sessionId, i.file, i.place, i.from, i.through, i.label]);
  });
}

export const readAccountantPhoto = (pool: DatabasePool, sessionId: string, evidenceId: string): Promise<AccountantPhoto | null> =>
  call(pool, "SELECT bm.accountant_photo($1::uuid,$2::uuid) AS value", [sessionId, evidenceId]);
