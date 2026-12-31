import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/**
 * Hours redesign (owner, 14 Nov 2026), migration 141: the team week across locations, the employee's own week,
 * and each location's Hours settings (on-time minutes, reminder times).
 */
export interface HoursSettings {
  readonly location_id: string;
  readonly on_time_minutes: number;
  readonly clock_in_reminder_minutes: number;
  readonly clock_out_reminder_minutes: number;
  readonly version: number;
}
export interface HoursLocation extends HoursSettings {
  readonly id: string;
  readonly name: string;
  readonly timezone: string;
  readonly can_change_settings?: boolean;
}
export type HoursDayStatus = "planned" | "on_shift" | "still_clocked_in" | "recorded" | "not_clocked_in" | "missing" | "extra" | "absent";
export interface HoursRecordRef { readonly id: string; readonly version: number; readonly starts_at: string; readonly ends_at: string }
export interface HoursDay {
  readonly kind: "shift" | "extra";
  readonly shift_id: string | null;
  readonly planned_start: string | null;
  readonly planned_end: string | null;
  readonly recorded_start: string | null;
  readonly recorded_end: string | null;
  readonly clock_started_at: string | null;
  /** How the clock for this shift was closed when the person did not do it: by the system or by a manager (migration 151). */
  readonly auto_stop?: "auto" | "forced" | null;
  /** Counted from the schedule: the person is on automatic clock in and out (migration 291). */
  readonly auto?: boolean;
  /** Who changed that day afterwards. */
  readonly auto_changed_by?: string | null;
  readonly planned_seconds: string;
  readonly break_seconds: string;
  readonly worked_seconds: string;
  readonly paid_seconds: string;
  readonly late_seconds: string | null;
  readonly early_leave_seconds: string | null;
  readonly status: HoursDayStatus;
  readonly records: readonly HoursRecordRef[];
}
export interface HoursRequest {
  readonly id: string;
  readonly version: number;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly seconds: string;
  readonly reason: string;
}
export interface HoursPerson {
  readonly employee_location_id: string;
  readonly location_id: string;
  readonly location_name: string;
  readonly timezone: string;
  readonly name: string;
  /** The person (membership) — two people may have the same name (FIN-06, migration 186). */
  readonly person_id: string;
  /** Works without using the app (migration 291). */
  readonly virtual?: boolean;
  readonly on_time_minutes: number;
  readonly planned_seconds: string;
  readonly worked_seconds: string;
  readonly paid_seconds: string;
  readonly late_count: number;
  readonly missing_count: number;
  readonly request_count: number;
  readonly still_clocked_in: boolean;
  readonly clock: { readonly id?: string; readonly started_at: string; readonly on_break: boolean; readonly shift_ends_at: string; readonly kind: string; readonly overdue: boolean } | null;
  readonly days: readonly HoursDay[];
  readonly requests: readonly HoursRequest[];
}
export interface HoursWeek {
  readonly week_start: string;
  readonly as_of: string;
  readonly locations: readonly HoursLocation[];
  readonly people: readonly HoursPerson[];
}

/** One extra-time request for Hours › Requests (migration 273). */
export interface HoursRequestItem {
  readonly id: string;
  readonly version: number;
  readonly state: "pending" | "approved" | "rejected";
  readonly employee_location_id: string;
  readonly person_id: string;
  readonly name: string;
  readonly location_id: string;
  readonly location_name: string;
  readonly timezone: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly seconds: string;
  readonly reason: string;
  readonly created_at: string;
  readonly reviewed_at: string | null;
  readonly reviewed_by_name: string | null;
  readonly reviewed_by_me: boolean;
  /** When Clock in was pressed, for a request that asks for time just before it (migration 282). */
  readonly pressed_at?: string | null;
  readonly can_decide: boolean;
  /** The person's time records that overlap the asked range: the part already clocked. */
  readonly recorded: readonly { readonly starts_at: string; readonly ends_at: string }[];
}
export interface HoursRequests {
  readonly as_of: string;
  readonly locations: readonly { readonly id: string; readonly name: string; readonly timezone: string }[];
  readonly requests: readonly HoursRequestItem[];
}

/** One clock as the team sees it: pressed, the start used, later starts and a discard with its reason (migration 282). */
export interface ClockHistoryItem {
  readonly id: string;
  readonly person_id: string;
  readonly name: string;
  readonly location_id: string;
  readonly location_name: string;
  readonly timezone: string;
  readonly kind: "shift" | "coverage";
  readonly shift_starts_at: string;
  readonly shift_ends_at: string;
  readonly pressed_at: string;
  readonly started_at: string;
  readonly stopped_at: string | null;
  readonly status: "open" | "finished" | "cancelled";
  readonly changes: readonly { readonly kind: "start_changed" | "discarded"; readonly from_at: string; readonly to_at: string | null; readonly reason: string | null; readonly at: string }[];
}
export interface ClockHistory { readonly as_of: string; readonly clocks: readonly ClockHistoryItem[] }

async function one<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === null || row === undefined) throw new Error("Hours unavailable.");
    return row;
  });
}

export function readTeamHours(pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string | null; readonly weekStart: string }): Promise<HoursWeek> {
  return one(pool, "SELECT bm.hours_team_week($1,$2,$3::date) AS result", [input.sessionId, input.locationId, input.weekStart]);
}

export function readHoursRequests(pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string | null; readonly decidedSince: string }): Promise<HoursRequests> {
  return one(pool, "SELECT bm.hours_requests($1,$2,$3::date) AS result", [input.sessionId, input.locationId, input.decidedSince]);
}

export function readClockHistory(pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string | null; readonly from: string; readonly through: string }): Promise<ClockHistory> {
  return one(pool, "SELECT bm.hours_clock_history($1,$2,$3::date,$4::date) AS result", [input.sessionId, input.locationId, input.from, input.through]);
}

export function readMyHours(pool: DatabasePool, input: { readonly sessionId: string; readonly weekStart: string }): Promise<HoursWeek> {
  return one(pool, "SELECT bm.hours_my_week($1,$2::date) AS result", [input.sessionId, input.weekStart]);
}

export function saveHoursSettings(pool: DatabasePool, input: {
  readonly sessionId: string; readonly locationId: string; readonly onTimeMinutes: number;
  readonly clockInReminderMinutes: number; readonly clockOutReminderMinutes: number; readonly expectedVersion: number;
}): Promise<HoursSettings> {
  return one(pool, "SELECT bm.hours_settings_save($1,$2,$3,$4,$5,$6) AS result", [input.sessionId, input.locationId,
    input.onTimeMinutes, input.clockInReminderMinutes, input.clockOutReminderMinutes, input.expectedVersion]);
}
