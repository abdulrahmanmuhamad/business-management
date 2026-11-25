import type { DatabasePool } from "./pool.js";
import { withApplicationTransaction, withWorkerTransaction } from "./pool.js";

/**
 * Closing months (owner, 19 Nov 2026; migration 166). A month closes 36 hours after its last business day ends; only
 * the owner reopens it, with a reason and a fresh passkey sign-in.
 */
export interface MonthCell {
  readonly location_id: string;
  readonly closes_at: string;
  readonly closed: boolean;
  readonly reopening: { readonly id: string; readonly ends_at: string; readonly reason: string; readonly managers_may_fix: boolean; readonly changes: number } | null;
  readonly changes_after_close: number;
}
export interface MonthsOverview {
  readonly starts_with: string | null;
  readonly locations: readonly { readonly id: string; readonly name: string; readonly timezone: string }[];
  readonly months: readonly { readonly month: string; readonly cells: readonly MonthCell[] }[];
}
export interface MonthChange {
  readonly id: string; readonly record_type: string; readonly operation: "INSERT" | "UPDATE" | "DELETE";
  readonly business_date: string; readonly changed_at: string; readonly who: string | null; readonly why: string | null;
  /** The version this change made (version 1 is the month as it closed) and what changed (migration 189, FIN-07). */
  readonly version?: number;
  readonly fields?: readonly { readonly field: string; readonly before: unknown; readonly after: unknown }[];
}
/** One version of a station's closed month: 1 as it closed, then one per reopening (migration 189, FIN-07). */
export interface MonthVersion {
  readonly version: number; readonly closed_at: string | null; readonly opened_at?: string; readonly open: boolean;
  readonly reason: string | null; readonly opened_by: string | null; readonly changes: number;
}
export interface AccountantChange extends MonthChange { readonly location: string; readonly month: string }

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => (await client.query<{ value: T }>(sql, [...values])).rows[0]?.value as T);
}

export function readMonthsOverview(pool: DatabasePool, sessionId: string): Promise<MonthsOverview> {
  return call(pool, "SELECT bm.months_overview($1::uuid) AS value", [sessionId]);
}
export function startMonthClosing(pool: DatabasePool, sessionId: string): Promise<{ readonly starts_with: string }> {
  return call(pool, "SELECT bm.month_close_start($1::uuid) AS value", [sessionId]);
}
export function reopenMonth(pool: DatabasePool, input: {
  readonly sessionId: string; readonly locationId: string | null; readonly month: string; readonly reason: string; readonly managersMayFix: boolean;
}): Promise<{ readonly reopened: readonly { readonly id: string; readonly location_id: string }[] }> {
  return call(pool, "SELECT bm.month_reopen($1::uuid,$2::uuid,$3::date,$4::text,$5::boolean) AS value",
    [input.sessionId, input.locationId, input.month, input.reason, input.managersMayFix]);
}
export function closeMonthAgain(pool: DatabasePool, sessionId: string, reopeningId: string): Promise<{ readonly state: "closed" | "already_closed" }> {
  return call(pool, "SELECT bm.month_close_again($1::uuid,$2::uuid) AS value", [sessionId, reopeningId]);
}
export function readMonthChanges(pool: DatabasePool, sessionId: string, locationId: string, month: string): Promise<{
  readonly closes_at?: string; readonly versions?: readonly MonthVersion[]; readonly items: readonly MonthChange[];
}> {
  return call(pool, "SELECT bm.month_changes_read($1::uuid,$2::uuid,$3::date) AS value", [sessionId, locationId, month]);
}
export function readAccountantChanges(pool: DatabasePool, sessionId: string, limit = 20): Promise<{ readonly items: readonly AccountantChange[] }> {
  return call(pool, "SELECT bm.accountant_changes($1::uuid,$2::integer) AS value", [sessionId, limit]);
}

/** Worker: one accountant email at a time (constant text; the details are behind sign-in). */
export interface AccountantMailItem { readonly label: string; readonly before: string; readonly after: string; readonly day: string; readonly who: string; readonly when: string }
export interface AccountantMailContent { readonly month: string; readonly location: string; readonly reason: string; readonly total: number; readonly items: readonly AccountantMailItem[] }
export interface AccountantMailClaim { readonly id: string; readonly tenant_id: string; readonly email: string; readonly token: string; readonly content: AccountantMailContent }
export async function claimAccountantMail(pool: DatabasePool): Promise<AccountantMailClaim | null> {
  return withWorkerTransaction(pool, async (client) =>
    (await client.query<AccountantMailClaim>("SELECT * FROM bm.accountant_mail_claim()")).rows[0] ?? null);
}
/** Just before sending: false means the accountant may no longer be emailed (the email is settled "not_authorized"). */
export async function recheckAccountantMail(pool: DatabasePool, input: { readonly id: string; readonly token: string }): Promise<boolean> {
  return withWorkerTransaction(pool, async (client) =>
    (await client.query<{ value: boolean }>("SELECT bm.accountant_mail_recheck($1::uuid,$2::uuid) AS value", [input.id, input.token])).rows[0]?.value === true);
}
/** Just before sending (migration 177): the address and counts as of now; null = do not send (already settled). */
export interface AccountantMailFinal { readonly email: string; readonly month: string; readonly location: string; readonly total: number }
export async function finalAccountantMail(pool: DatabasePool, input: { readonly id: string; readonly token: string }): Promise<AccountantMailFinal | null> {
  return withWorkerTransaction(pool, async (client) =>
    (await client.query<AccountantMailFinal>("SELECT * FROM bm.accountant_mail_final($1::uuid,$2::uuid)", [input.id, input.token])).rows[0] ?? null);
}
export async function settleAccountantMail(pool: DatabasePool, input: { readonly id: string; readonly token: string; readonly outcome: string }): Promise<boolean> {
  return withWorkerTransaction(pool, async (client) =>
    (await client.query<{ value: boolean }>("SELECT bm.accountant_mail_settle($1::uuid,$2::uuid,$3::text) AS value",
      [input.id, input.token, input.outcome])).rows[0]?.value === true);
}
