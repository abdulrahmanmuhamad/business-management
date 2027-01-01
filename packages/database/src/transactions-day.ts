import { withApplicationTransaction, type DatabasePool } from "./pool.js";
import type { PayoutPurpose, SafeDropCategory } from "./operations.js";

/**
 * One business day of Daily transactions (owner, 19 Dec 2026; migration 275). The page reads the parts separately, so a
 * part that can't be read leaves the others on screen.
 */
export const transactionsDayParts = ["safe_drops", "payouts", "pnc"] as const;
export type TransactionsDayPart = typeof transactionsDayParts[number];

export interface TransactionsDayEntry {
  readonly id: string;
  readonly kind: "safe_drop" | "payout";
  readonly version: number;
  readonly status: "active" | "cancelled";
  /** "restricted": an employee payment this person may not see. Everything that says whose or how much is null. */
  readonly projection: "authorized" | "creator_amount" | "restricted";
  readonly occurred_at: string | null;
  readonly created_at: string | null;
  readonly category: SafeDropCategory | null;
  readonly purpose: PayoutPurpose | null; /** The name of a category the store added; null for a standard one. */ readonly category_name: string | null;
  readonly method: "Cash" | "Check" | null;
  readonly amount: { readonly currency: string; readonly minor_units: string } | null;
  readonly notes: string | null;
  readonly invoice_number: string | null;
  readonly check_number: string | null;
  /** The vendor, or the employee paid. */
  readonly payee: string | null;
  readonly pay_period: { readonly from: string; readonly through: string } | null;
  readonly author_id: string | null;
  readonly author: string | null;
  /** The virtual employee this entry was made for (migration 291); `author` entered it. */
  readonly for_person?: string | null;
  readonly mine: boolean;
  /** Null when this person may not know whether there is a photo. */
  readonly evidence_ids: readonly string[] | null;
  /** The PNC report day a PNC entry counts on. */
  readonly pnc_day: string | null;
  readonly cancelled: { readonly at: string; readonly by: string; readonly reason: string } | null;
  readonly can_correct: boolean;
  readonly can_cancel: boolean;
}

export interface TransactionsDayPnc {
  readonly date: string;
  readonly cutoff: string;
  readonly setup: boolean;
  readonly owner: boolean;
  readonly receipt_cents: number | null;
  /** Marked "Didn't use PNC": the $0.00 receipt has no photo. */
  readonly not_used: boolean;
  readonly drops_cents: number;
  /** Receipt minus drops. */
  readonly difference_cents: number | null;
  readonly reading: boolean;
  /** A receipt sent to the managers that still needs its total. */
  readonly waiting_receipt_id: string | null;
  readonly can_write: boolean;
  readonly status: "open" | "no_receipt" | "matched" | "explained" | "difference";
}

export interface TransactionsDay {
  readonly business_date: string;
  readonly part: TransactionsDayPart;
  readonly entries: readonly TransactionsDayEntry[];
  /** Who made the changes to these entries, for an opened entry's history. */
  readonly people: readonly { readonly id: string; readonly name: string }[];
  /** When a PNC day ends here (HH:MM). */
  readonly pnc_cutoff: string;
  /** Only for part "pnc", and only for people who see the PNC days. */
  readonly pnc: TransactionsDayPnc | null;
}

export const readTransactionsDay = (pool: DatabasePool, input: { readonly sessionId: string; readonly supportGrantId?: string | null; readonly locationId: string; readonly businessDate: string; readonly part: TransactionsDayPart }): Promise<TransactionsDay> =>
  withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: TransactionsDay }>("SELECT bm.transactions_day_read($1,$2,$3,$4::date,$5) AS result",
      [input.sessionId, input.supportGrantId ?? null, input.locationId, input.businessDate, input.part]);
    const value = result.rows[0]?.result;
    if (value === undefined) throw new Error("The day could not be read.");
    return value;
  });
