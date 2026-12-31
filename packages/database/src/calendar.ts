import { withApplicationTransaction, withWorkerTransaction, type DatabasePool } from "./pool.js";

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

/** D-45 step 2: drafts and publishing. */
export interface CalendarSpotPublished {
  readonly assignment_id: string;
  readonly employee_location_assignment_id: string;
  readonly overlap_approved: boolean;
  /** The person's name, also when this work record has ended. */
  readonly person?: string | null;
  /** The published shift's version, for Split and Remove (migration 271). */
  readonly version?: number;
  /** Set when the shift is split between two people (migration 271). */
  readonly split?: ShiftSplit | null;
}

/** Migration 271: one part of a split shift. */
export interface ShiftSplitPart {
  readonly assignment_id: string;
  readonly part: number;
  readonly role: "main" | "cover";
  readonly employee_location_assignment_id: string;
  readonly person: string | null;
  /** "YYYY-MM-DDTHH:MM", location time. */
  readonly local_start: string;
  readonly local_end: string;
  readonly state: string;
}

/** A shift split between the main person and someone who covers its start, middle or end. */
export interface ShiftSplit {
  readonly split_id: string;
  readonly version: number;
  readonly kind: "start" | "middle" | "end";
  readonly reason: string;
  readonly cover_start: string;
  readonly cover_end: string;
  readonly parts: readonly ShiftSplitPart[];
}

export interface CalendarSpotDraft {
  readonly action: "assign" | "clear";
  readonly employee_location_assignment_id: string | null;
}

export interface CalendarSpot {
  readonly spot: number;
  /** True when the spot is above the people the shift needs that day (an extra, already-published person). */
  readonly beyond_needed: boolean;
  readonly published: CalendarSpotPublished | null;
  readonly draft: CalendarSpotDraft | null;
}

export interface CalendarListShift extends CalendarDayShift {
  /** The shift has started; it can no longer be drafted or published (use an override or cover). */
  readonly locked: boolean;
  readonly spots: readonly CalendarSpot[];
}

export interface CalendarUnmanagedAssignment {
  readonly assignment_id: string;
  readonly employee_location_assignment_id: string;
  readonly local_start: string;
  readonly local_end: string;
  readonly person?: string | null;
  /** Published version, for removing the shift. */
  readonly version?: number;
}

export interface CalendarListDay {
  readonly local_date: string;
  readonly shifts: readonly CalendarListShift[];
  /** Published assignments that day that the calendar did not create (old builder, overrides). */
  readonly unmanaged: readonly CalendarUnmanagedAssignment[];
}

export interface CalendarList {
  readonly location_id: string;
  readonly timezone: string;
  readonly today: string;
  readonly draft_count: number;
  readonly can_edit: boolean;
  readonly can_publish: boolean;
  readonly days: readonly CalendarListDay[];
}

export interface CalendarConflict {
  readonly local_date: string;
  readonly position: number;
  readonly spot: number;
  readonly employee_location_assignment_id: string;
  readonly kind: "other_shift" | "other_location" | "coverage" | "same_publication";
  readonly other_start?: string;
  readonly other_end?: string;
}

export type PublishCalendarResult =
  | { readonly status: "review_required"; readonly conflicts: readonly CalendarConflict[] }
  | {
      readonly status: "published"; readonly schedule_version_id: string; readonly version: number;
      readonly assigned: number; readonly cleared: number; readonly carried: number; readonly assignment_ids: readonly string[];
      /** Old drafts "Publish all" cleared away because they can never be published: the shift passed, or the person left (migration 290). */
      readonly dropped: number;
    };

/** Every day's shifts with each spot's published person and pending draft (at most 93 days). */
export function listCalendar(pool: DatabasePool, input: {
  sessionId: string; locationId: string; fromDate: string; throughDate: string;
}) {
  return call<CalendarList>(pool, "SELECT bm.list_calendar($1,$2,$3::date,$4::date) AS result",
    [input.sessionId, input.locationId, input.fromDate, input.throughDate]);
}

/** Puts a person in a spot (employeeLocationAssignmentId) or empties it (null), as a draft. */
export function saveCalendarDraft(pool: DatabasePool, input: {
  sessionId: string; locationId: string; date: string; position: number; spot: number; employeeLocationAssignmentId: string | null;
}) {
  return call<{ readonly local_date: string; readonly position: number; readonly spot: number; readonly draft: CalendarSpotDraft | null }>(
    pool, "SELECT bm.save_calendar_draft($1,$2,$3::date,$4::smallint,$5::smallint,$6::uuid) AS result",
    [input.sessionId, input.locationId, input.date, input.position, input.spot, input.employeeLocationAssignmentId]);
}

/** Throws away one spot's draft (position and spot given) or every draft from `fromDate` to `throughDate`. */
export function discardCalendarDrafts(pool: DatabasePool, input: {
  sessionId: string; locationId: string; fromDate: string; throughDate: string; position: number | null; spot: number | null;
}) {
  return call<{ readonly discarded: number }>(pool,
    "SELECT bm.discard_calendar_drafts($1,$2,$3::date,$4::date,$5::smallint,$6::smallint) AS result",
    [input.sessionId, input.locationId, input.fromDate, input.throughDate, input.position, input.spot]);
}

/**
 * Publishes drafts (`items` null = all of the location's drafts). When a person would be double-booked and
 * `acknowledgeOverlaps` is false nothing is written and the overlaps come back for review; send the same
 * publish again, with a new idempotency key, after the overlaps are acknowledged.
 */
export function publishCalendar(pool: DatabasePool, input: {
  sessionId: string; locationId: string; items: readonly { date: string; position: number; spot: number }[] | null;
  acknowledgeOverlaps: boolean; idempotencyKey: string;
}) {
  return call<PublishCalendarResult>(pool, "SELECT bm.publish_calendar($1,$2,$3::jsonb,$4,$5) AS result",
    [input.sessionId, input.locationId, input.items === null ? null : JSON.stringify(input.items), input.acknowledgeOverlaps, input.idempotencyKey]);
}

export interface CopyCalendarResult {
  readonly copied: number;
  /** Target spots left alone because someone is already published or drafted there. */
  readonly kept_existing: number;
  /** Spots that could not be drafted (no such shift that day, shift started, above the people needed, person not at the location). */
  readonly skipped: number;
}

/**
 * Copies who works each spot in `sourceDays` days from `sourceFrom` into drafts on later dates, `repeat` times in a row
 * ("Copy last week": 7 days once; "Fill month": 7 days repeated). Never overwrites; nothing is live until published.
 */
export function copyCalendarDrafts(pool: DatabasePool, input: {
  sessionId: string; locationId: string; sourceFrom: string; sourceDays: number; targetFrom: string; repeat: number;
}) {
  return call<CopyCalendarResult>(pool, "SELECT bm.copy_calendar_drafts($1,$2,$3::date,$4::integer,$5::date,$6::integer) AS result",
    [input.sessionId, input.locationId, input.sourceFrom, input.sourceDays, input.targetFrom, input.repeat]);
}

export interface RemoveShiftResult {
  readonly status: "removed";
  readonly assignment_id: string;
  readonly version: number;
}

/**
 * Takes a person off one published shift (owner, partner or manager who approves the schedule). Refused when
 * time, entries or reports are already recorded on it; the shift is kept as history with the reason.
 */
export function removeShiftAssignment(pool: DatabasePool, input: {
  sessionId: string; locationId: string; assignmentId: string; expectedVersion: number; reason: string; idempotencyKey: string;
}) {
  return call<RemoveShiftResult>(pool, "SELECT bm.remove_shift_assignment($1,$2,$3,$4,$5,$6) AS result",
    [input.sessionId, input.locationId, input.assignmentId, input.expectedVersion, input.reason, input.idempotencyKey]);
}

export interface EndDuplicateRecordResult {
  readonly status: "ended";
  readonly record_id: string;
  readonly version: number;
  readonly removed_shifts: number;
  readonly kept_shifts: number;
  readonly dropped_drafts: number;
}

/**
 * Owner or partner: ends one extra work record of a person who has two or more active ones at a location. Its
 * upcoming shifts must be identical copies of shifts on the other record and have nothing recorded; they are removed.
 */
export function endDuplicateLocationRecord(pool: DatabasePool, input: {
  sessionId: string; locationId: string; recordId: string; expectedVersion: number; idempotencyKey: string;
}) {
  return call<EndDuplicateRecordResult>(pool, "SELECT bm.end_duplicate_location_record($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.locationId, input.recordId, input.expectedVersion, input.idempotencyKey]);
}

export interface ShiftOutsideCalendar {
  readonly assignment_id: string;
  readonly employee_location_assignment_id: string;
  readonly person: string | null;
  readonly record_active: boolean;
  readonly local_start: string;
  readonly local_end: string;
  readonly started: boolean;
  readonly has_records: boolean;
  readonly removable: boolean;
}

/** Owner or partner: live and upcoming published shifts at a location that are not in a calendar spot. */
export function listShiftsOutsideCalendar(pool: DatabasePool, input: { sessionId: string; locationId: string }) {
  return call<{ readonly items: readonly ShiftOutsideCalendar[] }>(pool, "SELECT bm.list_shifts_outside_calendar($1,$2) AS result",
    [input.sessionId, input.locationId]);
}

/** Owner or partner: removes the chosen shifts outside the calendar; started shifts or shifts with saved work are kept. */
export function removeShiftsOutsideCalendar(pool: DatabasePool, input: {
  sessionId: string; locationId: string; assignmentIds: readonly string[]; idempotencyKey: string;
}) {
  return call<{ readonly status: "done"; readonly removed_shifts: number; readonly kept_shifts: number }>(pool,
    "SELECT bm.remove_shifts_outside_calendar($1,$2,$3::uuid[],$4) AS result",
    [input.sessionId, input.locationId, [...input.assignmentIds], input.idempotencyKey]);
}

/** Owner, 16 Nov 2026 (migration 150): the automatic "copy last week" switch (on by default) and the worker that does the copy. */
export interface CalendarAutocopy {
  readonly enabled: boolean;
  /** The last week filled automatically, if any. */
  readonly last: { readonly week_start: string; readonly copied: number; readonly skipped: number } | null;
}
export function readCalendarAutocopy(pool: DatabasePool, input: { sessionId: string; locationId: string }) {
  return call<CalendarAutocopy>(pool, "SELECT bm.calendar_autocopy_read($1,$2) AS result", [input.sessionId, input.locationId]);
}
export function setCalendarAutocopy(pool: DatabasePool, input: { sessionId: string; locationId: string; enabled: boolean }) {
  return call<{ readonly enabled: boolean }>(pool, "SELECT bm.calendar_autocopy_set($1,$2,$3) AS result", [input.sessionId, input.locationId, input.enabled]);
}
/** Worker: from Friday, an empty coming week (Monday start) gets last week's people, published. Returns how many locations were filled. */
export async function runCalendarAutocopy(pool: DatabasePool, asOf?: string): Promise<number> {
  return withWorkerTransaction(pool, async (client) => {
    const row = (await client.query<{ result: number }>("SELECT bm.calendar_autocopy($1::timestamptz) AS result", [asOf ?? null])).rows[0];
    return row?.result ?? 0;
  });
}

export interface SplitShiftResult { readonly status: "split"; readonly split: ShiftSplit }
export interface UndoShiftSplitResult { readonly status: "undone"; readonly split_id: string; readonly assignment_id: string }

/**
 * Migration 271: someone covers the start, middle or end of a published shift that has not started. Cover times are
 * location time ("YYYY-MM-DDTHH:MM"); the parts always add up to the original shift.
 */
export function splitShift(pool: DatabasePool, input: {
  sessionId: string; locationId: string; assignmentId: string; expectedVersion: number; coverEmployeeLocationId: string;
  coverStart: string; coverEnd: string; reason: string; idempotencyKey: string;
}) {
  return call<SplitShiftResult>(pool, "SELECT bm.split_shift($1,$2,$3,$4,$5,$6::timestamp,$7::timestamp,$8,$9) AS result",
    [input.sessionId, input.locationId, input.assignmentId, input.expectedVersion, input.coverEmployeeLocationId,
      input.coverStart, input.coverEnd, input.reason, input.idempotencyKey]);
}

/** Puts a split shift back as one shift for the main person while no part has started or has anything recorded. */
export function undoShiftSplit(pool: DatabasePool, input: {
  sessionId: string; locationId: string; splitId: string; expectedVersion: number; idempotencyKey: string;
}) {
  return call<UndoShiftSplitResult>(pool, "SELECT bm.undo_shift_split($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.locationId, input.splitId, input.expectedVersion, input.idempotencyKey]);
}
