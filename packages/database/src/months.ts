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
  /** Whether the month's kept copy (as closed) was provisional; null before a copy is kept (migration 194). */
  readonly provisional?: boolean | null;
  /** The worker gave up saving this closed version's copy (migration 223); the owner can try it again. */
  readonly copy_stuck?: boolean;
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
  /** The frozen copy kept for this version, if one was (migration 194). */
  readonly copy?: MonthCopyBrief | null;
}
/** What was missing when a month closed: POS days not sent or not checked, and fuel deliveries with no cost. */
export interface MonthCopyMissing { readonly pos_days?: readonly string[]; readonly fuel_costs?: number }
export interface MonthCopyBrief {
  readonly frozen_at: string; readonly provisional: boolean; readonly missing: MonthCopyMissing;
  /** "as_closed": kept when the month closed. "captured_later": the month closed before copies were kept (migration 205),
   * so this copy holds the numbers as they were when it was captured, not proven to be the month as it closed.
   * "derived": this view was added after the version was reopened; the copy is the owner's frozen copy of that version
   * narrowed to this view (migration 226, post-#240 audit CP15). */
  readonly provenance: "as_closed" | "captured_later" | "derived";
  /** For a derived copy (post-#252 audit CP30, migration 232): what the owner's copy it came from was, and when it was kept. */
  readonly source_provenance?: "as_closed" | "captured_later" | null; readonly source_frozen_at?: string | null;
}
export interface MonthCopyItem extends MonthCopyBrief { readonly version: number; readonly closed_at: string; readonly sha256: string }
/** One kept version of a station's month, with the numbers each file showed when it closed (migration 194, FIN-D). */
export interface MonthCopy extends MonthCopyItem {
  readonly month: string; readonly areas: readonly string[]; readonly accountant: boolean; readonly intact: boolean;
  readonly location: { readonly id: string; readonly name: string; readonly timezone: string };
  readonly files: Readonly<Record<string, unknown>>;
  /** For a derived copy: how it was narrowed, and the fingerprint of the owner copy it came from. */
  readonly projection?: number | null; readonly source_sha256?: string | null;
}
export interface AccountantChange extends MonthChange { readonly location: string; readonly month: string }

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => (await client.query<{ value: T }>(sql, [...values])).rows[0]?.value as T);
}

export function readMonthsOverview(pool: DatabasePool, sessionId: string): Promise<MonthsOverview> {
  return call(pool, "SELECT bm.months_overview($1::uuid) AS value", [sessionId]);
}
/** FX-11: what is still missing in an open month, per location (the same rule the close applies). */
export interface MonthChecklistLocation {
  readonly location_id: string; readonly location_name: string; readonly closes_at: string; readonly reopened: boolean;
  readonly pos: { readonly in_use: boolean | null; readonly not_sent: readonly string[]; readonly waiting: readonly string[]; readonly later: number };
  readonly fuel: { readonly no_cost: readonly { readonly record_id: string; readonly business_date: string }[] };
}
export interface MonthChecklist { readonly month: string; readonly locations: readonly MonthChecklistLocation[] }
export function readMonthChecklist(pool: DatabasePool, sessionId: string, month: string): Promise<MonthChecklist> {
  return call(pool, "SELECT bm.month_preclose_checklist($1::uuid, $2::date) AS value", [sessionId, month]);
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
/** The owner gives the worker five more tries at a closed version's copy it gave up on (post-#240 audit CP25, migration 223). */
export function retryMonthCopy(pool: DatabasePool, sessionId: string, locationId: string, month: string): Promise<{ readonly retried: number; readonly version: number }> {
  return call(pool, "SELECT bm.month_copy_retry($1::uuid,$2::uuid,$3::date) AS value", [sessionId, locationId, month]);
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

export function listMonthCopies(pool: DatabasePool, sessionId: string, locationId: string, month: string): Promise<{ readonly items: readonly MonthCopyItem[] }> {
  return call(pool, "SELECT bm.month_copies_list($1::uuid,$2::uuid,$3::date) AS value", [sessionId, locationId, month]);
}
export function readMonthCopy(pool: DatabasePool, sessionId: string, locationId: string, month: string, version: number): Promise<MonthCopy> {
  return call(pool, "SELECT bm.month_copy_read($1::uuid,$2::uuid,$3::date,$4::integer) AS value", [sessionId, locationId, month, version]);
}

/** The accountant read for each file a copy keeps, and the area it needs (null: every view). */
const copyReads = [
  ["summary", null, "accountant_summary"], ["sales", "sales", "accountant_sales"], ["fuel", "fuel", "accountant_fuel"],
  ["payouts", "payouts", "accountant_payouts"], ["pay", "pay", "accountant_pay"], ["cash", "cash", "accountant_cash"],
  ["lottery", "lottery_ebt", "accountant_lottery"]
] as const;

/**
 * Takes the next due copy of a closed month (migration 194): the same reads the accountant files use, all in one
 * repeatable-read transaction so every file shows the same moment, then keeps them.
 */
export async function processOneMonthCopy(pool: DatabasePool): Promise<{ readonly status: "idle" | "saved" | "stale" | "lost" | "derived" }> {
  // Post-#240 audit CP15 (migration 226): earlier closed versions for a view added later, from the frozen owner copy.
  const derived = await withWorkerTransaction(pool, async (client) =>
    (await client.query<{ value: number }>("SELECT bm.month_copy_derive() AS value")).rows[0]?.value ?? 0);
  if (derived > 0) return { status: "derived" };
  const claim = await withWorkerTransaction(pool, async (client) =>
    (await client.query<{ value: { id: string; token: string; location_id: string; month: string; through: string; areas: string[] } | null }>(
      "SELECT bm.month_copy_claim() AS value")).rows[0]?.value ?? null);
  if (claim === null) return { status: "idle" };
  return withWorkerTransaction(pool, async (client) => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await client.query("SELECT set_config('bm.month_copy_token', $1, true)", [claim.token]);
    const files: Record<string, unknown> = {};
    for (const [file, area, fn] of copyReads) {
      if (area !== null && !claim.areas.includes(area)) continue;
      files[file] = (await client.query<{ value: unknown }>(`SELECT bm.${fn}($1::uuid,$2::text,$3::date,$4::date) AS value`,
        [claim.id, `loc:${claim.location_id}`, claim.month, claim.through])).rows[0]?.value;
    }
    const saved = (await client.query<{ value: { status: "saved" | "stale" | "lost" } }>("SELECT bm.month_copy_save($1::uuid,$2::uuid,$3::jsonb) AS value",
      [claim.id, claim.token, JSON.stringify(files)])).rows[0]?.value;
    return { status: saved?.status ?? "lost" };
  });
}
