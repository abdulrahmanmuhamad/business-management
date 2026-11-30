import { describe, expect, it } from "vitest";
import { type ClockState, type PlannedShift, clockableShift, clockReminder, shiftRecordFromClock, clockCoverage, clockIn, clockOut, clockShifts, endBreak, loadClock, nextShift, runningShift, saveClock, startBreak } from "../../apps/web/lib/work-clock";

const shift = { id: "s1", kind: "shift" as const, locationId: "L", startsAt: "2026-11-07T11:00:00Z", endsAt: "2026-11-07T23:00:00Z" };
const at = (iso: string) => Date.parse(iso);
function started(iso: string): ClockState {
  const state = clockIn(shift, "E", at(iso));
  if (state === null) throw new Error("clock in refused");
  return state;
}

describe("work clock", () => {
  it("keeps only published shifts of the location", () => {
    const items = [
      { id: "a", state: "published", location_id: "L", starts_at: shift.startsAt, ends_at: shift.endsAt },
      { id: "b", state: "draft", location_id: "L", starts_at: shift.startsAt, ends_at: shift.endsAt },
      { id: "c", state: "published", location_id: "M", starts_at: shift.startsAt, ends_at: shift.endsAt },
      { id: "d", state: "published", location_id: "L", starts_at: "nope", ends_at: shift.endsAt }
    ];
    expect(clockShifts(items, "L").map((item) => item.id)).toEqual(["a"]);
  });

  it("runs only from shift start up to its end", () => {
    expect(runningShift([shift], at("2026-11-07T10:59:59Z"))).toBeNull();
    expect(runningShift([shift], at("2026-11-07T11:00:00Z"))?.id).toBe("s1");
    expect(runningShift([shift], at("2026-11-07T23:00:00Z"))).toBeNull();
    expect(nextShift([shift], at("2026-11-07T10:00:00Z"))?.id).toBe("s1");
    expect(nextShift([shift], at("2026-11-07T12:00:00Z"))).toBeNull();
  });

  it("refuses to clock in outside the shift", () => {
    expect(clockIn(shift, "E", at("2026-11-07T10:00:00Z"))).toBeNull();
    expect(clockIn(shift, "E", at("2026-11-07T23:30:00Z"))).toBeNull();
    expect(clockIn(shift, "E", at("2026-11-07T11:05:00Z"))?.startedAt).toBe("2026-11-07T11:05:00Z");
  });

  it("records breaks and closes an open break at clock out", () => {
    let state = started("2026-11-07T11:00:00Z");
    state = startBreak(state, at("2026-11-07T14:00:00Z"));
    state = endBreak(state, at("2026-11-07T14:30:00Z"));
    state = startBreak(state, at("2026-11-07T17:00:00Z"));
    const result = clockOut(state, shift, at("2026-11-07T17:20:00Z"));
    expect(result).toMatchObject({ ok: true, startsAt: "2026-11-07T11:00:00Z", endsAt: "2026-11-07T17:20:00Z", endedAtShiftEnd: false });
    if (result.ok) expect(result.breaks).toEqual([
      { startsAt: "2026-11-07T14:00:00Z", endsAt: "2026-11-07T14:30:00Z" },
      { startsAt: "2026-11-07T17:00:00Z", endsAt: "2026-11-07T17:20:00Z" }
    ]);
  });

  it("stops the record at the shift end", () => {
    const state = started("2026-11-07T11:00:00Z");
    const result = clockOut(state, shift, at("2026-11-08T01:00:00Z"));
    expect(result).toMatchObject({ ok: true, endsAt: "2026-11-07T23:00:00Z", endedAtShiftEnd: true });
  });

  it("rejects a zero-length shift record and a missing shift", () => {
    const state = started("2026-11-07T11:00:00Z");
    expect(clockOut(state, shift, at("2026-11-07T11:00:00Z"))).toEqual({ ok: false, reason: "too_short" });
    expect(clockOut(state, null, at("2026-11-07T12:00:00Z"))).toEqual({ ok: false, reason: "shift_missing" });
    expect(clockOut(state, { ...shift, id: "other" }, at("2026-11-07T12:00:00Z"))).toEqual({ ok: false, reason: "shift_missing" });
  });

  it("clocks against temporary coverage only when no shift is running", () => {
    const items = [
      { id: "c1", status: "active", location_id: "L", starts_at: "2026-11-07T10:00:00Z", ends_at: "2026-11-07T14:00:00Z" },
      { id: "c2", status: "revoked", location_id: "L", starts_at: "2026-11-07T10:00:00Z", ends_at: "2026-11-07T14:00:00Z" },
      { id: "c3", status: "active", location_id: "M", starts_at: "2026-11-07T10:00:00Z", ends_at: "2026-11-07T14:00:00Z" }
    ];
    const coverage = clockCoverage(items, "L");
    expect(coverage.map((item) => item.id)).toEqual(["c1"]);
    expect(runningShift([...coverage, shift], at("2026-11-07T10:30:00Z"))?.kind).toBe("coverage");
    expect(runningShift([...coverage, shift], at("2026-11-07T12:00:00Z"))?.kind).toBe("shift");
    const state = clockIn(coverage[0] ?? shift, "E", at("2026-11-07T10:30:00Z"));
    expect(state?.kind).toBe("coverage");
    if (state === null) return;
    expect(clockOut(state, coverage[0] ?? null, at("2026-11-07T11:30:00Z"))).toMatchObject({ ok: true, endsAt: "2026-11-07T11:30:00Z" });
    expect(clockOut(state, shift, at("2026-11-07T11:30:00Z"))).toEqual({ ok: false, reason: "shift_missing" });
  });

  it("saves, reloads and clears the running clock for one work location", () => {
    const data = new Map<string, string>();
    const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value), removeItem: (key: string) => void data.delete(key) };
    const state = started("2026-11-07T11:00:00Z");
    saveClock(storage, state, "E");
    expect(loadClock(storage, "E")).toEqual(state);
    expect(loadClock(storage, "OTHER")).toBeNull();
    data.set("bm.clock.E", "{not json");
    expect(loadClock(storage, "E")).toBeNull();
    saveClock(storage, null, "E");
    expect(data.size).toBe(0);
  });
});


describe("Hours redesign clock helpers (owner, 14 Nov 2026)", () => {
  const base = Date.parse("2026-11-12T12:00:00Z");
  const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString().replace(/\.\d{3}Z$/u, "Z");
  const shift = (id: string, start: number, end: number, recorded = false): PlannedShift => ({ id, locationId: "loc", locationName: "Belair", timezone: "UTC",
    employeeLocationId: "rel", startsAt: at(start), endsAt: at(end), recorded });
  const settings = () => ({ clockIn: 15, clockOut: 10 });
  const open = (started: number, end = 480) => ({ kind: "shift" as const, source_id: "a", source_starts_at: at(0), source_ends_at: at(end), started_at: at(started),
    break_started_at: null, stopped_at: null, location_id: "loc" });

  it("opens clock-in two hours before a shift and prefers the shift running now", () => {
    expect(clockableShift([shift("a", 121, 300)], base)).toBeNull();
    expect(clockableShift([shift("a", 120, 300)], base)?.id).toBe("a");
    expect(clockableShift([shift("a", -10, 300), shift("b", 30, 300)], base)?.id).toBe("a");
    expect(clockableShift([shift("a", -10, 300, true)], base)).toBeNull();
  });

  it("reminds to clock in, then late, then clock out, then still clocked in", () => {
    expect(clockReminder([shift("a", 16, 300)], null, base, settings)).toBeNull();
    expect(clockReminder([shift("a", 15, 300)], null, base, settings)).toMatchObject({ kind: "clock_in_soon", minutes: 15 });
    expect(clockReminder([shift("a", -8, 300)], null, base, settings)).toMatchObject({ kind: "late", minutes: 8 });
    expect(clockReminder([], open(-120, 200), base, settings)).toMatchObject({ kind: "on_shift", minutes: 120 });
    expect(clockReminder([], open(-120, 10), base, settings)).toMatchObject({ kind: "clock_out_soon", minutes: 10 });
    expect(clockReminder([], open(-480, -25), base, settings)).toMatchObject({ kind: "still_clocked_in", minutes: 25 });
    expect(clockReminder([shift("a", -8, 300)], { ...open(-120), stopped_at: at(-1) }, base, settings)).toBeNull();
  });

  it("saves the shift time and offers the early and late minutes as extra time", () => {
    const stopped = { ...open(-20, 480), stopped_at: at(480), clocked_out_at: at(505), breaks: [{ starts_at: at(-10), ends_at: at(-5) }, { starts_at: at(60), ends_at: at(90) }] };
    const record = shiftRecordFromClock(stopped);
    expect(record).toMatchObject({ startsAt: at(0), endsAt: at(480), early: { startsAt: at(-20), endsAt: at(0) }, after: { startsAt: at(480), endsAt: at(505) } });
    expect(record?.breaks).toEqual([{ starts_at: at(60), ends_at: at(90) }]);
    expect(shiftRecordFromClock({ ...open(5, 480), stopped_at: at(300), clocked_out_at: at(300), breaks: [] })).toMatchObject({ startsAt: at(5), early: null, after: null });
    expect(shiftRecordFromClock({ ...open(-30), stopped_at: null, breaks: [] })).toBeNull();
  });
  // Post-#240 audit CP22: stopped at 22:10 for a 22:00 shift end; a save retried at 22:40 still suggests 22:00-22:10.
  it("keeps the extra time ending when the person clocked out, however late the save is retried", () => {
    const stopped = { ...open(-60, 480), stopped_at: at(480), clocked_out_at: at(490), breaks: [] };
    expect(shiftRecordFromClock(stopped)?.after).toEqual({ startsAt: at(480), endsAt: at(490) });
    expect(shiftRecordFromClock({ ...stopped, clocked_out_at: null })?.after).toBeNull();
  });
});
