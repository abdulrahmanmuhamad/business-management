import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/**
 * Pay redesign (owner, 14 Nov 2026), migration 142: hours × rate per pay period, pay schedules, paying someone (all or
 * part of what is due, photo required), rates, location pay settings, and the owner's advances.
 */
export type PayFrequency = "weekly" | "biweekly" | "semimonthly" | "monthly";
export type PayStatus = "needs_rate" | "needs_schedule" | "nothing" | "not_paid" | "part_paid" | "paid";
export interface PaySchedule { readonly frequency: PayFrequency; readonly pay_weekday: number | null; readonly anchor: string | null; readonly source: "own" | "location" }
export interface PayRow {
  readonly employee_location_id: string;
  readonly location_id: string;
  readonly location_name: string;
  readonly timezone: string;
  readonly name: string;
  /** The person (membership) — two people may have the same name (FIN-06, migration 186). */
  readonly person_id: string;
  /** Works without using the app (migration 291). */
  readonly virtual?: boolean;
  readonly schedule: PaySchedule | null;
  readonly period_start: string;
  readonly period_end: string;
  readonly is_period: boolean;
  readonly rate: string | null;
  readonly has_rate: boolean;
  readonly paid_seconds: string;
  readonly overtime_seconds: string;
  /** The range's overtime premium on its own (migration 211); missing in older answers. */
  readonly overtime_premium_minor?: string;
  readonly rate_missing: boolean;
  readonly currency: string;
  readonly earned_minor: string;
  readonly paid_minor: string;
  readonly due_minor: string;
  readonly status: PayStatus;
  readonly advance_left_minor: string | null;
}
export interface PayLocation { readonly id: string; readonly name: string; readonly timezone: string; readonly can_pay: boolean; readonly can_rate: boolean; readonly can_settings: boolean }
export interface PayTeam { readonly owner: boolean; readonly mode: PayMode; readonly from: string; readonly through: string; readonly locations: readonly PayLocation[]; readonly rows: readonly PayRow[] }
export type PayMode = "payday" | "current" | "last" | "range";
export interface PayDay { readonly date: string; readonly paid_seconds: string; readonly rate: string | null; readonly earned_minor: string }
export interface PayPayment { readonly kind: "payment" | "advance"; readonly amount_minor: string; readonly at: string; readonly method: string; readonly check_number: string | null; readonly recorded_by: string | null; readonly evidence_ids: readonly string[] }
export interface PayAdvance {
  readonly id: string; readonly version: number; readonly employee_location_id: string; readonly location_id: string; readonly state: string;
  readonly requested_minor: string; readonly given_minor: string; readonly repaid_minor: string; readonly left_minor: string;
  readonly requested_date: string; readonly decided_at: string | null; readonly reason: string | null; readonly name: string; readonly location_name: string;
  readonly repayments: readonly { readonly id: string; readonly amount_minor: string; readonly date: string; readonly how: "cash" | "pay"; readonly note: string | null }[];
}
export interface PayPerson {
  readonly row: PayRow;
  readonly days: readonly PayDay[];
  readonly can_pay: boolean;
  readonly can_rate: boolean;
  readonly owner: boolean;
  readonly payments: readonly PayPayment[];
  readonly advances: readonly PayAdvance[] | null;
  readonly rates: readonly { readonly rate: string; readonly effective_from: string }[] | null;
  readonly own_schedule: { readonly frequency: PayFrequency; readonly pay_weekday: number | null; readonly anchor: string | null } | null;
  /** The schedule in force today (migration 267); missing in older answers. */
  readonly schedule_now?: { readonly frequency: PayFrequency; readonly pay_weekday: number | null; readonly anchor: string | null } | null;
  /** A saved schedule change still waiting to start, and the day it starts (migration 267). */
  readonly schedule_change?: { readonly starts: string; readonly frequency: PayFrequency | null; readonly pay_weekday: number | null; readonly anchor: string | null } | null;
}
/** One pay period's share of chosen dates (migration 267). Earlier payments count against the period's earliest days first. */
export interface PayRangePart {
  readonly period_start: string; readonly period_end: string; readonly from: string; readonly through: string; readonly paid_seconds: string;
  readonly earned_minor: string; readonly already_paid_minor: string; readonly due_minor: string; readonly period_due_minor: string; readonly rate_missing: boolean;
}
export interface PayRangeQuote {
  readonly employee_location_id: string; readonly from: string; readonly through: string; readonly can_pay: boolean; readonly parts: readonly PayRangePart[];
  readonly earned_minor: string; readonly already_paid_minor: string; readonly due_minor: string; readonly rate_missing: boolean;
}
export interface PayRangeReceipt {
  readonly status: "paid"; readonly from: string; readonly through: string; readonly amount_minor: string;
  readonly parts: readonly { readonly period_start: string; readonly period_end: string; readonly amount_minor: string }[];
}
export interface PaySettings {
  readonly location_id: string; readonly overtime_enabled: boolean; readonly overtime_after_hours: string; readonly overtime_multiplier: string;
  readonly default_frequency: PayFrequency | null; readonly default_pay_weekday: number | null; readonly default_anchor: string | null;
  readonly version: number; readonly can_change: boolean; readonly owner: boolean;
  readonly managers: readonly { readonly membership_id: string; readonly name: string; readonly can_set_rates: boolean }[] | null;
}
export interface PayAdvances { readonly waiting: readonly PayAdvance[]; readonly open: readonly PayAdvance[]; readonly closed: readonly PayAdvance[] }
export interface MyPayItem {
  readonly current: PayRow;
  readonly days: readonly PayDay[];
  readonly previous?: PayRow;
  readonly past: readonly PayRow[];
  readonly payments?: readonly { readonly amount_minor: string; readonly at: string; readonly method: string; readonly period_end: string }[];
}

async function one<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === null || row === undefined) throw new Error("Pay unavailable.");
    return row;
  });
}

export const readTeamPay = (pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string | null; readonly mode: PayMode; readonly from: string; readonly through: string }) =>
  one<PayTeam>(pool, "SELECT bm.pay_team($1,$2,$3,$4::date,$5::date) AS result", [input.sessionId, input.locationId, input.mode, input.from, input.through]);
export const readPayPerson = (pool: DatabasePool, input: { readonly sessionId: string; readonly employeeLocationId: string; readonly from: string; readonly through: string }) =>
  one<PayPerson>(pool, "SELECT bm.pay_person($1,$2,$3::date,$4::date) AS result", [input.sessionId, input.employeeLocationId, input.from, input.through]);
/** What is due for chosen dates, split by pay period (migration 267). */
export const readPayRangeQuote = (pool: DatabasePool, input: { readonly sessionId: string; readonly employeeLocationId: string; readonly from: string; readonly through: string }) =>
  one<PayRangeQuote>(pool, "SELECT bm.pay_range_quote($1,$2,$3::date,$4::date) AS result", [input.sessionId, input.employeeLocationId, input.from, input.through]);
/** Pay for chosen dates: one payout split over the pay periods, earliest first (migration 267). */
export const recordPayRange = (pool: DatabasePool, input: {
  readonly sessionId: string; readonly employeeLocationId: string; readonly from: string; readonly through: string; readonly amountMinor: string;
  readonly method: "Cash" | "Check"; readonly checkNumber: string | null; readonly evidenceIds: readonly string[]; readonly key: string;
}) => one<PayRangeReceipt>(pool, "SELECT bm.pay_record_range($1,$2,$3::date,$4::date,$5::bigint,$6,$7,$8::uuid[],$9) AS result",
  [input.sessionId, input.employeeLocationId, input.from, input.through, input.amountMinor, input.method, input.checkNumber, input.evidenceIds, input.key]);
export const recordPay = (pool: DatabasePool, input: {
  readonly sessionId: string; readonly employeeLocationId: string; readonly from: string; readonly through: string; readonly amountMinor: string;
  readonly method: "Cash" | "Check" | null; readonly checkNumber: string | null; readonly evidenceIds: readonly string[];
  readonly advanceId: string | null; readonly advanceMinor: string | null; readonly key: string;
}) => one<{ status: string; row: PayRow }>(pool, "SELECT bm.pay_record($1,$2,$3::date,$4::date,$5::bigint,$6,$7,$8::uuid[],$9,$10::bigint,$11) AS result",
  [input.sessionId, input.employeeLocationId, input.from, input.through, input.amountMinor, input.method, input.checkNumber, input.evidenceIds,
    input.advanceId, input.advanceMinor, input.key]);
/** Operations "Employee payment" (migration 195, FIN-A): the same pay command as Team Pay, for the period the date falls in. */
export const recordPayFromOperations = (pool: DatabasePool, input: {
  readonly sessionId: string; readonly locationId: string; readonly employeeLocationId: string; readonly periodDate: string; readonly amountMinor: string;
  readonly method: "Cash" | "Check"; readonly checkNumber: string | null; readonly evidenceIds: readonly string[]; readonly occurredAt: string;
  readonly notes: string | null; readonly key: string;
}) => one<{ status: "paid"; period_start: string; period_end: string }>(pool,
  "SELECT bm.pay_record_operations($1,$2,$3,$4::date,$5::bigint,$6,$7,$8::uuid[],$9::timestamptz,$10,$11) AS result",
  [input.sessionId, input.locationId, input.employeeLocationId, input.periodDate, input.amountMinor, input.method, input.checkNumber, input.evidenceIds,
    input.occurredAt, input.notes, input.key]);
/** A person's last few pay periods (dates only), for the Operations form. */
export const readPayPeriodsForOperations = (pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string; readonly employeeLocationId: string }) =>
  one<{ items: readonly { from: string; through: string; current: boolean }[] }>(pool, "SELECT bm.pay_periods_operations($1,$2,$3) AS result",
    [input.sessionId, input.locationId, input.employeeLocationId]);
export const setPayRate = (pool: DatabasePool, input: { readonly sessionId: string; readonly employeeLocationId: string; readonly hourlyRate: string; readonly effectiveFrom: string }) =>
  one<{ status: string }>(pool, "SELECT bm.pay_set_rate($1,$2,$3::numeric,$4::date) AS result", [input.sessionId, input.employeeLocationId, input.hourlyRate, input.effectiveFrom]);
export const setPaySchedule = (pool: DatabasePool, input: { readonly sessionId: string; readonly employeeLocationIds: readonly string[]; readonly frequency: PayFrequency | null; readonly payWeekday: number | null; readonly anchor: string | null }) =>
  one<{ status: string; count: number }>(pool, "SELECT bm.pay_set_schedule($1,$2::uuid[],$3,$4::smallint,$5::date) AS result",
    [input.sessionId, input.employeeLocationIds, input.frequency, input.payWeekday, input.anchor]);
export const readPaySettings = (pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string }) =>
  one<PaySettings>(pool, "SELECT bm.pay_settings_read($1,$2) AS result", [input.sessionId, input.locationId]);
export const savePaySettings = (pool: DatabasePool, input: {
  readonly sessionId: string; readonly locationId: string; readonly overtimeEnabled: boolean; readonly overtimeAfterHours: string; readonly overtimeMultiplier: string;
  readonly defaultFrequency: PayFrequency | null; readonly defaultPayWeekday: number | null; readonly defaultAnchor: string | null;
  readonly rateManagers: readonly string[] | null; readonly expectedVersion: number;
}) => one<PaySettings>(pool, "SELECT bm.pay_settings_save($1,$2,$3,$4::numeric,$5::numeric,$6,$7::smallint,$8::date,$9::uuid[],$10) AS result",
  [input.sessionId, input.locationId, input.overtimeEnabled, input.overtimeAfterHours, input.overtimeMultiplier, input.defaultFrequency,
    input.defaultPayWeekday, input.defaultAnchor, input.rateManagers, input.expectedVersion]);
export const readPayAdvances = (pool: DatabasePool, input: { readonly sessionId: string }) =>
  one<PayAdvances>(pool, "SELECT bm.pay_advances($1) AS result", [input.sessionId]);
export const recordAdvancePaidBack = (pool: DatabasePool, input: { readonly sessionId: string; readonly advanceId: string; readonly amountMinor: string; readonly paidOn: string; readonly how: "cash" | "pay"; readonly note: string | null; readonly key: string }) =>
  one<{ status: string; advance: PayAdvance }>(pool, "SELECT bm.pay_advance_repay($1,$2,$3::bigint,$4::date,$5,$6,$7) AS result",
    [input.sessionId, input.advanceId, input.amountMinor, input.paidOn, input.how, input.note, input.key]);
/** expectedVersion: the advance version the person saw (migration 222), so the same request repeated replays its answer. */
export const decideAdvance = (pool: DatabasePool, input: { readonly sessionId: string; readonly advanceId: string; readonly approve: boolean; readonly key: string; readonly expectedVersion?: number }) =>
  one<{ status: string; advance: PayAdvance }>(pool, "SELECT bm.pay_advance_decide($1,$2,$3,$4,$5::integer) AS result",
    [input.sessionId, input.advanceId, input.approve, input.key, input.expectedVersion ?? null]);
export const readMyPay = (pool: DatabasePool, input: { readonly sessionId: string }) =>
  one<{ items: readonly MyPayItem[] }>(pool, "SELECT bm.pay_my($1) AS result", [input.sessionId]);
