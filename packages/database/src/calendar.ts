import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/** D-45: the per-location shift pattern behind the shift calendar. */
export type CalendarDuty = "pos_report" | "pnc_report";

export interface CalendarShiftInput {
  readonly label: string;
  /** "HH:MM", 30-minute steps. */
  readonly start: string;
  /** "HH:MM"; at or before the start means the next day. */
  readonly end: string;
  readonly staff_needed: number;
  readonly duties: readonly CalendarDuty[];
}

export interface CalendarPatternShift extends CalendarShiftInput {
  readonly position: number;
  readonly end_day_offset: 0 | 1;
}

export interface CalendarPattern {
  readonly id: string;
  readonly effective_from: string;
  readonly version: number;
  readonly shifts: readonly CalendarPatternShift[];
}

export interface CalendarDayShift {
  readonly position: number;
  readonly label: string;
  readonly start: string;
  readonly end: string;
  readonly end_day_offset: 0 | 1;
  readonly default_staff_needed: number;
  /** People needed after any one-day override. */
  readonly staff_needed: number;
  readonly overridden: boolean;
  readonly override_reason: string | null;
  readonly duties: readonly CalendarDuty[];
}

export interface CalendarDay {
  readonly local_date: string;
  readonly shifts: readonly CalendarDayShift[];
}

export interface CalendarView {
  readonly location_id: string;
  readonly timezone: string;
  readonly today: string;
  readonly can_edit: boolean;
  readonly version: number;
  readonly patterns: readonly CalendarPattern[];
  readonly days: readonly CalendarDay[];
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === null || row === undefined) throw new Error("Calendar capability unavailable.");
    return row;
  });
}

/** The pattern in force each day from `fromDate` to `throughDate` (at most 93 days), plus the patterns that apply. */
export function getCalendarPattern(pool: DatabasePool, input: {
  sessionId: string; locationId: string; fromDate: string; throughDate: string;
}) {
  return call<CalendarView>(pool, "SELECT bm.get_calendar_pattern($1,$2,$3::date,$4::date) AS result",
    [input.sessionId, input.locationId, input.fromDate, input.throughDate]);
}

export interface SetCalendarPatternResult {
  readonly pattern_id: string;
  readonly version: number;
  readonly effective_from: string;
  readonly cleared_day_needs: number;
}

/** Saves the pattern that starts on `effectiveFrom` (today or later). `expectedVersion` is the view's `version`. */
export function setCalendarPattern(pool: DatabasePool, input: {
  sessionId: string; locationId: string; effectiveFrom: string; shifts: readonly CalendarShiftInput[]; expectedVersion: number;
}) {
  return call<SetCalendarPatternResult>(pool, "SELECT bm.set_calendar_pattern($1,$2,$3::date,$4::jsonb,$5) AS result",
    [input.sessionId, input.locationId, input.effectiveFrom, JSON.stringify(input.shifts), input.expectedVersion]);
}

/** Changes the people needed for one shift on one day; `staffNeeded` null puts the pattern value back. */
export function setCalendarDayNeed(pool: DatabasePool, input: {
  sessionId: string; locationId: string; date: string; position: number; staffNeeded: number | null; reason: string | null;
}) {
  return call<CalendarDay>(pool, "SELECT bm.set_calendar_day_need($1,$2,$3::date,$4::smallint,$5,$6) AS result",
    [input.sessionId, input.locationId, input.date, input.position, input.staffNeeded, input.reason]);
}
