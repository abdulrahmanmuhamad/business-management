import { withApplicationTransaction, type DatabasePool, type TenantClient } from "./pool.js";
import { entryForPerson } from "./virtual-employees.js";

/**
 * PNC by day (owner, 14 Nov 2026): each day's closing receipt against the PNC Safe drops from 10:00 PM the night
 * before to 10:00 PM. Migration 139.
 */
export type PncReceiptState = "reading" | "saved" | "unreadable" | "sent" | "duplicate" | "replaced";
/** "other_day": the printed Period Ended is not the picked day. "slow": the reader did not answer (migration 155). */
export type PncReceiptProblem = "unreadable" | "other_site" | "other_safe" | "not_cutoff" | "future" | "setup" | "other_day" | "slow" | "period_unread";

export interface PncReceipt {
  readonly id: string;
  readonly version: number;
  readonly state: PncReceiptState;
  readonly problem: PncReceiptProblem | null;
  readonly receipt_date: string | null;
  /** The day the uploader picked (migration 155). */
  readonly chosen_date: string | null;
  readonly report_number: string | null;
  readonly total_cents: number | null;
  readonly cashiers: readonly { readonly name: string; readonly cents: number }[];
  readonly period_started: string | null;
  readonly period_ended: string | null;
  /** Saved receipts: whether the day's PNC Safe drops equal the Day Totals total. */
  readonly matches: boolean | null;
  /** The day was marked "Didn't use PNC" (migration 276): a $0.00 receipt without a photo. */
  readonly not_used: boolean;
  /** Null only for a day marked not used. */
  readonly evidence_id: string | null;
  readonly submitted_by: string;
  readonly submitted_at: string;
  readonly typed_by: string | null;
  /** Where the receipt's day came from (migration 218): the printed period, a person who typed or confirmed it, or, for
   *  receipts filed before that, the day the uploader picked when the period could not be read. */
  readonly period_source?: "printed" | "typed" | "picked_day" | null;
  readonly sent_at: string | null;
}

export interface PncReceiptDetail extends PncReceipt {
  readonly unreadable_tries: number;
  readonly can_send: boolean;
  readonly can_type: boolean;
  /** Managers and owners, saved receipts only. */
  readonly drops_cents: number | null;
  readonly difference_cents: number | null;
}

export type PncDayStatus = "open" | "matched" | "difference" | "explained" | "no_receipt";

export interface PncDay {
  readonly date: string;
  readonly drops_cents: number;
  readonly drop_count: number;
  readonly receipt: { readonly id: string; readonly total_cents: number; readonly report_number: string | null; readonly typed: boolean; readonly not_used: boolean } | null;
  readonly difference_cents: number | null;
  readonly reason: { readonly text: string; readonly by: string; readonly version: number } | null;
  readonly status: PncDayStatus;
}

export interface PncMonth {
  readonly month: string;
  readonly today: string;
  readonly manage: boolean;
  readonly owner: boolean;
  readonly can_upload: boolean;
  /** The month is closed and not reopened. */
  readonly closed: boolean;
  readonly setup: boolean;
  readonly cutoff: string;
  readonly days: readonly PncDay[];
  readonly waiting: readonly PncReceipt[];
  readonly mine: readonly PncReceipt[];
}

export interface PncDropChange { readonly was: "PNC Safe" | "Reg Safe" | "Liquid Cash"; readonly was_pnc_day: string | null; readonly by: string; readonly at: string }
/** other_type: kept as Weekend or 1's and 5's; other_day: PNC, on the day before or after; extra: on this day; twice: on this day more than once. */
export interface PncLikelyCause {
  readonly id: string; readonly why: "other_type" | "other_day" | "extra" | "twice"; readonly category: "PNC Safe" | "Reg Safe" | "Liquid Cash";
  readonly cents: number; readonly at: string; readonly business_date: string; readonly pnc_day: string | null; readonly person: string;
}

export interface PncDayDetail {
  /** The exact inputs the day's difference is worked out from (migration 213); a reason is saved against it. */
  readonly comparison: string;
  readonly date: string;
  readonly today: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly receipt: PncReceipt | null;
  readonly drops_cents: number;
  readonly difference_cents: number | null;
  readonly drops: readonly { readonly id: string; readonly business_date: string; readonly at: string; readonly cents: number; readonly member: string | null; readonly person: string;
    /** Set when the drop was changed to PNC, or to this PNC day, after it was recorded (migration 274). */
    readonly change: PncDropChange | null }[];
  /** Entries with exactly the missing or extra amount. */
  readonly likely: readonly PncLikelyCause[];
  /** Earlier totals of the saved receipt, newest first. */
  readonly total_changes: readonly { readonly before_cents: number; readonly total_cents: number; readonly by: string; readonly at: string }[];
  readonly people: readonly { readonly person: string; readonly printed_name: string | null; readonly receipt_cents: number | null; readonly drops_cents: number }[];
  readonly cashiers_read: boolean;
  readonly reason: { readonly text: string; readonly by: string; readonly at: string; readonly version: number } | null;
  readonly earlier: readonly PncReceipt[];
  readonly can_write: boolean;
}

export interface PncSetup {
  readonly site_name: string | null;
  readonly safe_serial: string | null;
  readonly owner: boolean;
  readonly version: number;
  readonly cashiers: readonly { readonly name: string; readonly membership_id: string | null }[];
  readonly people: readonly { readonly membership_id: string; readonly name: string }[];
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[], before?: (client: TenantClient) => Promise<void>): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    await before?.(client);
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === undefined || row === null) throw new Error("PNC unavailable.");
    return row as T;
  });
}

/** A support session (supportGrantId) may read months and days; it never writes. */
export const readPncMonth = (pool: DatabasePool, input: { sessionId: string; supportGrantId?: string | null; locationId: string; month: string }) =>
  call<PncMonth>(pool, "SELECT bm.pnc_month_read($1,$2,$3,$4::date) AS result", [input.sessionId, input.supportGrantId ?? null, input.locationId, `${input.month}-01`]);

export const readPncDay = (pool: DatabasePool, input: { sessionId: string; supportGrantId?: string | null; locationId: string; date: string }) =>
  call<PncDayDetail>(pool, "SELECT bm.pnc_day_read($1,$2,$3,$4::date) AS result", [input.sessionId, input.supportGrantId ?? null, input.locationId, input.date]);

export const submitPncReceipt = (pool: DatabasePool, input: {
  sessionId: string; locationId: string; evidenceId: string; evidenceVersion: number; key: string; receiptDate?: string | null; /** The virtual employee it is for (migration 291). */ forEmployee?: string | undefined;
}) => call<PncReceipt>(pool, "SELECT bm.pnc_receipt_submit($1,$2,$3,$4,$5,$6::date) AS result",
  [input.sessionId, input.locationId, input.evidenceId, input.evidenceVersion, input.key, input.receiptDate ?? null], (client) => entryForPerson(client, input));

export const readPncReceipt = (pool: DatabasePool, input: { sessionId: string; locationId: string; receiptId: string }) =>
  call<PncReceiptDetail>(pool, "SELECT bm.pnc_receipt_read($1,$2,$3) AS result", [input.sessionId, input.locationId, input.receiptId]);

export const sendPncReceipt = (pool: DatabasePool, input: { sessionId: string; locationId: string; receiptId: string }) =>
  call<PncReceipt>(pool, "SELECT bm.pnc_receipt_send($1,$2,$3) AS result", [input.sessionId, input.locationId, input.receiptId]);

export const typePncReceipt = (pool: DatabasePool, input: {
  sessionId: string; locationId: string; receiptId: string; expectedVersion: number; date: string; cents: number;
}) => call<PncReceipt>(pool, "SELECT bm.pnc_receipt_type($1,$2,$3,$4,$5::date,$6::bigint) AS result",
  [input.sessionId, input.locationId, input.receiptId, input.expectedVersion, input.date, input.cents]);

/** The PNC machine was not used that day: saves a $0.00 receipt, no photo and no reader (migration 276). */
export const markPncDayNotUsed = (pool: DatabasePool, input: { sessionId: string; locationId: string; date: string }) =>
  call<PncReceipt>(pool, "SELECT bm.pnc_day_not_used($1,$2,$3::date) AS result", [input.sessionId, input.locationId, input.date]);

/** Takes "not used" back; the day has no receipt again. */
export const undoPncDayNotUsed = (pool: DatabasePool, input: { sessionId: string; locationId: string; receiptId: string; expectedVersion: number }) =>
  call<PncReceipt>(pool, "SELECT bm.pnc_day_not_used_undo($1,$2,$3,$4) AS result", [input.sessionId, input.locationId, input.receiptId, input.expectedVersion]);

/** Corrects the total of a saved receipt that was read wrong (migration 274). */
export const correctPncReceiptTotal = (pool: DatabasePool, input: { sessionId: string; locationId: string; receiptId: string; expectedVersion: number; cents: number }) =>
  call<PncReceipt>(pool, "SELECT bm.pnc_receipt_correct($1,$2,$3,$4,$5::bigint) AS result",
    [input.sessionId, input.locationId, input.receiptId, input.expectedVersion, input.cents]);

/** Saves (or, empty, clears) a day's reason. With expectedDifferenceCents (the difference shown), a save after it changed is refused (migration 196). */
export const savePncReason = (pool: DatabasePool, input: { sessionId: string; locationId: string; date: string; reason: string; expectedVersion: number;
  expectedDifferenceCents?: number | null; expectedComparison: string }) =>
  call<{ status: string }>(pool, "SELECT bm.pnc_reason_save($1,$2,$3::date,$4,$5,$6::bigint,$7) AS result",
    [input.sessionId, input.locationId, input.date, input.reason, input.expectedVersion, input.expectedDifferenceCents ?? null, input.expectedComparison]);

export const readPncSetup = (pool: DatabasePool, input: { sessionId: string; locationId: string }) =>
  call<PncSetup>(pool, "SELECT bm.pnc_setup_read($1,$2) AS result", [input.sessionId, input.locationId]);

export const savePncSetup = (pool: DatabasePool, input: {
  sessionId: string; locationId: string; expectedVersion: number; siteName: string; safeSerial: string;
  cashiers: readonly { readonly name: string; readonly membership_id: string }[];
}) => call<{ status: string }>(pool, "SELECT bm.pnc_setup_save($1,$2,$3,$4,$5,$6::jsonb) AS result",
  [input.sessionId, input.locationId, input.expectedVersion, input.siteName, input.safeSerial, JSON.stringify(input.cashiers)]);
