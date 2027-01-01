import type { DatabasePool } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";
import type { AccountantArea } from "./accountant.js";
import type { FuelProduct } from "./fuel-ledger.js";
import type { PayoutPurpose } from "./operations.js";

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
  readonly payouts?: { readonly vendors: number; /** Only with the Employee pay switch. */ readonly pay?: number; readonly owner: number; readonly count: number; /** Categories the store added (migration 293); missing in months closed before. */ readonly added?: readonly { readonly key: string; readonly name: string; readonly cents: number }[] };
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
  readonly record_id: string; readonly location_id: string; readonly date: string; readonly purpose: PayoutPurpose; /** The name of a category the store added. */ readonly category_name?: string | null;
  readonly method: "Cash" | "Check"; readonly amount_cents: number; readonly vendor_id: string | null; readonly paid_to: string; readonly other: boolean;
  readonly invoice_number: string | null; readonly check_number: string | null; readonly note: string | null; readonly recorded_by: string | null;
  readonly photos: readonly string[]; readonly change: AccountantChangeItem | null;
}
export interface AccountantPayouts {
  readonly from: string; readonly through: string; readonly locations: readonly AccountantLocationRef[]; readonly photos_allowed: boolean;
  /** Payroll payouts are listed only with the Employee pay switch (migration 173). */
  readonly pay_allowed: boolean;
  readonly year: number; readonly items: readonly AccountantPayout[];
  readonly vendors_year: readonly { readonly name: string; readonly other: boolean; readonly cents: number; readonly payouts: number }[];
}

export interface AccountantChanges { readonly all: number; readonly unseen: number; readonly items: readonly AccountantChangeItem[] }

export type AccountantFile = "month" | "summary" | "sales" | "fuel" | "payouts" | "vendors" | "pay" | "cash" | "lottery";

/** Employee pay (migration 171): hours and pay per person per location; the rate only with "Show pay rates". */
export interface AccountantPayPerson {
  readonly location_id: string; readonly name: string; readonly paid_seconds: number; readonly overtime_seconds: number;
  readonly earned: number; readonly paid: number; readonly rate_missing: boolean; readonly rate: string | null;
}
export interface AccountantPayPayment {
  readonly record_id: string; readonly location_id: string; readonly date: string; readonly name: string;
  readonly method: "Cash" | "Check"; readonly amount: number; readonly check_number: string | null;
  readonly for: readonly { readonly advance: boolean; readonly start: string | null; readonly end: string | null; readonly amount: number }[] | null;
}
export interface AccountantPay {
  readonly from: string; readonly through: string; readonly locations: readonly AccountantLocationRef[]; readonly show_rates: boolean;
  readonly people: readonly AccountantPayPerson[]; readonly payments: readonly AccountantPayPayment[];
}

/** Cash & bank (migration 171). A place he may not see is "Another location" / "Bank account". */
export interface AccountantCashEnd { readonly location_id: string | null; readonly text: string }
export interface AccountantCash {
  readonly from: string; readonly through: string; readonly locations: readonly AccountantLocationRef[];
  readonly drops: readonly { readonly location_id: string; readonly kind: string; readonly cents: number; readonly count: number }[];
  readonly pnc_days: readonly { readonly location_id: string; readonly date: string; readonly drops: number; readonly deposit: number | null;
    readonly report_number: string | null; readonly difference: number | null; readonly reason: string | null; readonly open: boolean }[];
  readonly tills: readonly { readonly location_id: string; readonly date: string; readonly shift: string | null; readonly register: number | null;
    readonly cashier: string; readonly short_over: number }[];
  readonly short_over: Readonly<Record<string, number>>;
  readonly movements: readonly { readonly id: string; readonly kind: "pickup" | "convert" | "transfer"; readonly date: string; readonly cents: number;
    readonly from: AccountantCashEnd; readonly to: AccountantCashEnd; readonly side: "in" | "out" | "inside"; readonly location_id: string;
    readonly by: string; readonly note: string | null; readonly state: "active" | "undone"; readonly undo_reason: string | null }[];
}

/** Lottery & EBT (migration 171): each lottery day (register and actual), scratch-offs per game, EBT per day. */
export interface AccountantLotteryDay {
  readonly location_id: string; readonly date: string; readonly entered: boolean;
  readonly lotto_register: number | null; readonly lotto_actual: number | null;
  readonly scratch_register: number | null; readonly scratch_actual: number | null; readonly scratch_missing: number;
  readonly payout_register: number | null; readonly payout_actual: number | null; readonly ebt: number;
}
export interface AccountantLottery {
  readonly from: string; readonly through: string; readonly locations: readonly AccountantLocationRef[];
  readonly days: readonly AccountantLotteryDay[];
  readonly games: readonly { readonly location_id: string; readonly game: string; readonly ticket: number; readonly tickets: number; readonly cents: number }[];
}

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

export const readAccountantPay = (pool: DatabasePool, i: PeriodInput): Promise<AccountantPay> =>
  call(pool, "SELECT bm.accountant_pay($1::uuid,$2::text,$3::date,$4::date) AS value", [i.sessionId, i.place, i.from, i.through]);
export const readAccountantCash = (pool: DatabasePool, i: PeriodInput): Promise<AccountantCash> =>
  call(pool, "SELECT bm.accountant_cash($1::uuid,$2::text,$3::date,$4::date) AS value", [i.sessionId, i.place, i.from, i.through]);
export const readAccountantLottery = (pool: DatabasePool, i: PeriodInput): Promise<AccountantLottery> =>
  call(pool, "SELECT bm.accountant_lottery($1::uuid,$2::text,$3::date,$4::date) AS value", [i.sessionId, i.place, i.from, i.through]);

export const readAccountantChangeList = (pool: DatabasePool, sessionId: string, unseen: boolean): Promise<AccountantChanges> =>
  call(pool, "SELECT bm.accountant_changes_list($1::uuid,$2::boolean) AS value", [sessionId, unseen]);
/** One page of Changes, newest first (migration 183). `before` is the previous page's `next`. */
export interface AccountantChangePage extends AccountantChanges { readonly next: { readonly at: string; readonly id: string } | null }
export const readAccountantChangePage = (pool: DatabasePool, input: { readonly sessionId: string; readonly unseen: boolean; readonly before?: { readonly at: string; readonly id: string }; readonly limit?: number }): Promise<AccountantChangePage> =>
  call(pool, "SELECT bm.accountant_changes_page($1::uuid,$2::boolean,$3::timestamptz,$4::uuid,$5::integer) AS value",
    [input.sessionId, input.unseen, input.before?.at ?? null, input.before?.id ?? null, input.limit ?? 50]);
/** "Mark as unread" (migration 183): removes his own read marks. */
export const markAccountantChangesUnseen = (pool: DatabasePool, sessionId: string, ids: readonly string[]): Promise<{ readonly unmarked: number }> =>
  call(pool, "SELECT bm.accountant_changes_unseen($1::uuid,$2::uuid[]) AS value", [sessionId, [...ids]]);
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
