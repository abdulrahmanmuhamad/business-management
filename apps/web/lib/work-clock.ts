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
