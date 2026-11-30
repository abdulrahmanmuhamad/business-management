/**
 * Clock in / Clock out for an employee's own published shift or temporary coverage.
 * The clock only reads the schedule and keeps a start time on this device. Shift time is saved through the
 * normal own-time-log API, which checks the whole interval against the shift; time worked under temporary
 * coverage (no shift) is sent as an unscheduled-work request for a manager to approve.
 * These are work records, not proof of physical attendance.
 */

export type ClockKind = "shift" | "coverage";

export interface ClockShift {
  readonly id: string;
  readonly kind: ClockKind;
  readonly locationId: string;
  readonly startsAt: string;
  readonly endsAt: string;
}

export interface ClockBreak { readonly startsAt: string; readonly endsAt: string }

export interface ClockState {
  readonly kind: ClockKind;
  readonly employeeLocationId: string;
  readonly shiftId: string;
  readonly startedAt: string;
  readonly breakStartedAt: string | null;
  readonly breaks: readonly ClockBreak[];
}

export type ClockMoment = "before_shift" | "in_shift" | "after_shift";

const instant = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Published shifts (as the own-schedule list returns them) that can be clocked against. */
export function clockShifts(items: readonly Record<string, unknown>[], locationId: string): readonly ClockShift[] {
  return items.flatMap((item) => item.state === "published" && item.location_id === locationId &&
      typeof item.id === "string" && typeof item.starts_at === "string" && typeof item.ends_at === "string" &&
      Number.isFinite(Date.parse(item.starts_at)) && Number.isFinite(Date.parse(item.ends_at))
    ? [{ id: item.id, kind: "shift" as const, locationId, startsAt: item.starts_at, endsAt: item.ends_at }] : []);
}

/** The person's own temporary coverage at the location (as the own coverage list returns it), not revoked. */
export function clockCoverage(items: readonly Record<string, unknown>[], locationId: string): readonly ClockShift[] {
  return items.flatMap((item) => (item.status === "active" || item.status === "scheduled") && item.location_id === locationId &&
      typeof item.id === "string" && typeof item.starts_at === "string" && typeof item.ends_at === "string" &&
      Number.isFinite(Date.parse(item.starts_at)) && Number.isFinite(Date.parse(item.ends_at))
    ? [{ id: item.id, kind: "coverage" as const, locationId, startsAt: item.starts_at, endsAt: item.ends_at }] : []);
}

/** The shift (or else coverage) running right now, if any. Open from its start up to (not including) its end. */
export function runningShift(shifts: readonly ClockShift[], now: number): ClockShift | null {
  const running = shifts.filter((shift) => Date.parse(shift.startsAt) <= now && now < Date.parse(shift.endsAt));
  return running.find((shift) => shift.kind === "shift") ?? running[0] ?? null;
}

/** The next shift that has not started, for the "Clock in opens at" hint. */
export function nextShift(shifts: readonly ClockShift[], now: number): ClockShift | null {
  return [...shifts].filter((shift) => Date.parse(shift.startsAt) > now)
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))[0] ?? null;
}

export function clockIn(shift: ClockShift, employeeLocationId: string, now: number): ClockState | null {
  if (!(Date.parse(shift.startsAt) <= now && now < Date.parse(shift.endsAt))) return null;
  return { kind: shift.kind, employeeLocationId, shiftId: shift.id, startedAt: instant(now), breakStartedAt: null, breaks: [] };
}

export function startBreak(state: ClockState, now: number): ClockState {
  if (state.breakStartedAt !== null || state.breaks.length >= 30) return state;
  return { ...state, breakStartedAt: instant(now) };
}

export function endBreak(state: ClockState, now: number): ClockState {
  if (state.breakStartedAt === null) return state;
  const ended = instant(now);
  const breaks = Date.parse(ended) > Date.parse(state.breakStartedAt) ? [...state.breaks, { startsAt: state.breakStartedAt, endsAt: ended }] : state.breaks;
  return { ...state, breakStartedAt: null, breaks };
}

export type ClockOutResult =
  | { readonly ok: true; readonly startsAt: string; readonly endsAt: string; readonly breaks: readonly ClockBreak[]; readonly endedAtShiftEnd: boolean }
  | { readonly ok: false; readonly reason: "too_short" | "shift_missing" };

/**
 * Turns the running clock into the time record to save. Work after the shift end is not recorded here
 * (it is a request for unscheduled work); an open break is closed at clock-out.
 */
export function clockOut(state: ClockState, shift: ClockShift | null, now: number): ClockOutResult {
  if (shift === null || shift.id !== state.shiftId || shift.kind !== state.kind) return { ok: false, reason: "shift_missing" };
  const shiftEnd = Date.parse(shift.endsAt);
  const endMs = Math.min(now, shiftEnd);
  const endsAt = instant(endMs), startMs = Date.parse(state.startedAt);
  if (!(endMs - startMs >= 1000)) return { ok: false, reason: "too_short" };
  const closed = state.breakStartedAt === null ? state : endBreak(state, endMs);
  const breaks = closed.breaks.filter((item) => Date.parse(item.startsAt) >= startMs && Date.parse(item.endsAt) <= endMs && Date.parse(item.endsAt) > Date.parse(item.startsAt));
  return { ok: true, startsAt: state.startedAt, endsAt, breaks, endedAtShiftEnd: now > shiftEnd };
}

const storageKey = (employeeLocationId: string): string => `bm.clock.${employeeLocationId}`;

export function loadClock(storage: Pick<Storage, "getItem"> | null, employeeLocationId: string): ClockState | null {
  try {
    const raw = storage?.getItem(storageKey(employeeLocationId));
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<ClockState>;
    if (value.employeeLocationId !== employeeLocationId || typeof value.shiftId !== "string" || typeof value.startedAt !== "string" ||
        !Number.isFinite(Date.parse(value.startedAt)) || !Array.isArray(value.breaks)) return null;
    return { kind: value.kind === "coverage" ? "coverage" : "shift", employeeLocationId, shiftId: value.shiftId, startedAt: value.startedAt,
      breakStartedAt: typeof value.breakStartedAt === "string" ? value.breakStartedAt : null,
      breaks: value.breaks.filter((item): item is ClockBreak => typeof item?.startsAt === "string" && typeof item?.endsAt === "string") };
  } catch { return null; }
}

export function saveClock(storage: Pick<Storage, "setItem" | "removeItem"> | null, state: ClockState | null, employeeLocationId: string): void {
  try {
    if (state === null) storage?.removeItem(storageKey(employeeLocationId));
    else storage?.setItem(storageKey(employeeLocationId), JSON.stringify(state));
  } catch { /* the clock then lives only on this page */ }
}

/* ---- Hours redesign (owner, 14 Nov 2026): clock in early, reminders on My day. ---- */

/** Clock in opens this long before a shift starts (migration 141 enforces the same). */
export const EARLY_CLOCK_IN_MS = 2 * 3600_000;

/** One of the person's own published shifts, as the My hours read returns it. */
export interface PlannedShift {
  readonly id: string;
  readonly locationId: string;
  readonly locationName: string;
  readonly timezone: string;
  readonly employeeLocationId: string;
  readonly startsAt: string;
  readonly endsAt: string;
  /** Time is already saved for this shift. */
  readonly recorded: boolean;
}

/** The shift a clock-in would be for: one running now first, else the next one within the early window. */
export function clockableShift(shifts: readonly PlannedShift[], now: number): PlannedShift | null {
  const open = shifts.filter((shift) => !shift.recorded && Date.parse(shift.startsAt) - EARLY_CLOCK_IN_MS <= now && now < Date.parse(shift.endsAt));
  const running = open.filter((shift) => Date.parse(shift.startsAt) <= now).sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  return running[0] ?? [...open].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))[0] ?? null;
}

export interface OpenClockLike {
  readonly kind: ClockKind;
  readonly source_id: string;
  readonly source_starts_at: string;
  readonly source_ends_at: string;
  readonly started_at: string;
  readonly break_started_at: string | null;
  readonly stopped_at: string | null;
  readonly location_id: string;
}
export interface ReminderMinutes { readonly clockIn: number; readonly clockOut: number }
export type ClockReminder =
  | { readonly kind: "clock_in_soon"; readonly shift: PlannedShift; readonly minutes: number }
  | { readonly kind: "late"; readonly shift: PlannedShift; readonly minutes: number }
  | { readonly kind: "on_shift"; readonly endsAt: string; readonly minutes: number }
  | { readonly kind: "clock_out_soon"; readonly endsAt: string; readonly minutes: number }
  | { readonly kind: "still_clocked_in"; readonly endsAt: string; readonly minutes: number };

/**
 * What the top card on My day should say now. minutes: until the start (clock_in_soon), late by (late), worked so far
 * (on_shift), until the end (clock_out_soon) or past the end (still_clocked_in). Null when there is nothing to remind.
 */
export function clockReminder(shifts: readonly PlannedShift[], clock: OpenClockLike | null, now: number,
  settings: (locationId: string) => ReminderMinutes): ClockReminder | null {
  const whole = (ms: number) => Math.max(0, Math.floor(ms / 60_000));
  if (clock !== null && clock.stopped_at === null) {
    const end = Date.parse(clock.source_ends_at), minutes = settings(clock.location_id).clockOut;
    if (now >= end) return { kind: "still_clocked_in", endsAt: clock.source_ends_at, minutes: whole(now - end) };
    if (now >= end - minutes * 60_000) return { kind: "clock_out_soon", endsAt: clock.source_ends_at, minutes: Math.max(1, Math.ceil((end - now) / 60_000)) };
    return { kind: "on_shift", endsAt: clock.source_ends_at, minutes: whole(now - Date.parse(clock.started_at)) };
  }
  if (clock !== null) return null;
  const next = shifts.filter((shift) => !shift.recorded && now < Date.parse(shift.endsAt))
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))[0];
  if (next === undefined) return null;
  const start = Date.parse(next.startsAt);
  if (now >= start) return { kind: "late", shift: next, minutes: whole(now - start) };
  if (now >= start - settings(next.locationId).clockIn * 60_000) return { kind: "clock_in_soon", shift: next, minutes: Math.max(1, Math.ceil((start - now) / 60_000)) };
  return null;
}

/**
 * Turns a stopped clock into the time record for its shift: the record runs from the shift start (or the real start if
 * later) to the stop; minutes before the start and after the end are extra time to ask for.
 */
/**
 * The shift time to save from a stopped clock, and the minutes outside the shift the person may ask for. Post-#240
 * audit CP22: the time after the shift ends at the moment they clocked out (clocked_out_at, kept by the server), so a
 * save retried later suggests the same minutes; a clock without that moment suggests none after the shift.
 */
export function shiftRecordFromClock(clock: OpenClockLike & { readonly breaks: readonly { readonly starts_at: string; readonly ends_at: string }[]; readonly clocked_out_at?: string | null }): { readonly startsAt: string; readonly endsAt: string; readonly breaks: readonly { readonly starts_at: string; readonly ends_at: string }[];
    readonly early: { readonly startsAt: string; readonly endsAt: string } | null; readonly after: { readonly startsAt: string; readonly endsAt: string } | null } | null {
  if (clock.stopped_at === null) return null;
  const shiftStart = Date.parse(clock.source_starts_at), shiftEnd = Date.parse(clock.source_ends_at), real = Date.parse(clock.started_at);
  const start = Math.max(real, shiftStart), end = Date.parse(clock.stopped_at);
  if (!(end > start)) return null;
  const breaks = clock.breaks.filter((item) => Date.parse(item.starts_at) >= start && Date.parse(item.ends_at) <= end && Date.parse(item.ends_at) > Date.parse(item.starts_at));
  const early = shiftStart - real >= 60_000 ? { startsAt: instant(real), endsAt: instant(shiftStart) } : null;
  const out = clock.clocked_out_at ? Date.parse(clock.clocked_out_at) : end;
  const after = out - shiftEnd >= 60_000 && end >= shiftEnd ? { startsAt: instant(shiftEnd), endsAt: instant(Math.floor(out / 1000) * 1000) } : null;
  return { startsAt: instant(start), endsAt: instant(end), breaks, early, after };
}
