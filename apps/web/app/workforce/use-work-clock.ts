"use client";

import { useMyAutoClock } from "../virtual/auto-clock";
import { useCallback, useEffect, useMemo, useState } from "react";
import { apiGet, apiSend, idempotencyKey, type ApiRecord } from "../module-client-utils";
import { shiftRecordFromClock, type PlannedShift, type ReminderMinutes } from "../../lib/work-clock";

/** The person's running clock as the server keeps it (migration 130). */
export interface ServerClock {
  readonly id: string;
  readonly version: number;
  readonly location_id: string;
  readonly location_name: string | null;
  readonly employee_location_id: string;
  readonly kind: "shift" | "coverage";
  readonly source_id: string;
  readonly source_starts_at: string;
  readonly source_ends_at: string;
  /** When Clock in was pressed: the clock never starts before it (migration 282). */
  readonly pressed_at: string;
  readonly started_at: string;
  readonly break_started_at: string | null;
  readonly breaks: readonly { readonly starts_at: string; readonly ends_at: string }[];
  readonly stopped_at: string | null;
}
interface HoursLocation { readonly id: string; readonly name: string; readonly timezone: string; readonly clock_in_reminder_minutes: number; readonly clock_out_reminder_minutes: number; readonly on_time_minutes: number }
interface HoursDayLite { readonly kind: string; readonly shift_id: string | null; readonly planned_start: string | null; readonly planned_end: string | null; readonly status: string }
interface HoursPersonLite { readonly employee_location_id: string; readonly location_id: string; readonly location_name: string; readonly timezone: string; readonly days: readonly HoursDayLite[]; readonly requests: readonly { readonly id: string; readonly starts_at: string; readonly ends_at: string }[] }
interface HoursWeekLite { readonly locations: readonly HoursLocation[]; readonly people: readonly HoursPersonLite[] }
export interface ExtraTime { readonly employeeLocationId: string; readonly startsAt: string; readonly endsAt: string; readonly why: "early" | "after" }
export interface Coverage { readonly id: string; readonly locationId: string; readonly startsAt: string; readonly endsAt: string }

/** Monday (YYYY-MM-DD) of the week holding this moment, by the calendar date on this device. */
export function mondayOf(ms: number): string {
  const date = new Date(ms), day = (date.getDay() + 6) % 7;
  const monday = new Date(date.getFullYear(), date.getMonth(), date.getDate() - day);
  return `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, "0")}-${String(monday.getDate()).padStart(2, "0")}`;
}

/** Shared by My hours and the reminder card on My day: my clock, my shifts this week, and the clock actions. */
export function useWorkClock(enabled = true) {
  const [now, setNow] = useState(() => Date.now());
  const [clock, setClock] = useState<ServerClock | null>(null);
  const [weeks, setWeeks] = useState<readonly HoursWeekLite[]>([]);
  const [coverage, setCoverage] = useState<readonly Coverage[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const at = Date.now(), list = [...new Set([mondayOf(at - 12 * 3600_000), mondayOf(at)])];
    try {
      const [mine, ...read] = await Promise.all([
        apiGet<{ clock: ServerClock | null }>("/api/v1/me/clock"),
        ...list.map((week) => apiGet<HoursWeekLite>(`/api/v1/me/hours?week=${week}`))
      ]);
      setClock(mine.clock); setWeeks(read); setError(null);
    } catch (problem) { setError(problem instanceof Error ? problem.message : "Your clock could not be read."); }
    finally { setLoaded(true); }
    void apiGet<{ items?: ApiRecord[] }>("/api/v1/me/coverage-grants?limit=100").then((page) => setCoverage((page.items ?? []).flatMap((item) =>
      (item.status === "active" || item.status === "scheduled") && typeof item.id === "string" && typeof item.location_id === "string" &&
      typeof item.starts_at === "string" && typeof item.ends_at === "string"
        ? [{ id: item.id, locationId: item.location_id, startsAt: item.starts_at, endsAt: item.ends_at }] : []))).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (!enabled) return;
    const first = window.setTimeout(() => void refresh(), 0);
    const tick = window.setInterval(() => setNow(Date.now()), 20_000);
    const back = () => { if (document.visibilityState === "visible") { setNow(Date.now()); void refresh(); } };
    document.addEventListener("visibilitychange", back);
    return () => { window.clearTimeout(first); window.clearInterval(tick); document.removeEventListener("visibilitychange", back); };
  }, [refresh, enabled]);

  // Shifts counted from the schedule need no clock (owner, 31 Dec 2026).
  const auto = useMyAutoClock(enabled);
  const shifts = useMemo<readonly PlannedShift[]>(() => {
    const seen = new Map<string, PlannedShift>();
    for (const week of weeks) for (const person of week.people) for (const day of person.days) {
      if (day.kind !== "shift" || day.shift_id === null || day.planned_start === null || day.planned_end === null) continue;
      const store = auto?.stores.find((item) => item.employee_location_id === person.employee_location_id);
      if (store !== undefined && Date.parse(day.planned_start) >= Date.parse(store.since)) continue;
      seen.set(day.shift_id, { id: day.shift_id, locationId: person.location_id, locationName: person.location_name, timezone: person.timezone,
        employeeLocationId: person.employee_location_id, startsAt: day.planned_start, endsAt: day.planned_end,
        recorded: day.status === "recorded" || day.status === "missing" });
    }
    return [...seen.values()].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  }, [weeks, auto]);
  /** The earlier start already asked for on the running clock, still waiting. */
  const earlierAsked = useMemo(() => {
    if (clock === null) return null;
    const pressed = Date.parse(clock.pressed_at);
    return weeks.flatMap((week) => week.people).filter((person) => person.location_id === clock.location_id).flatMap((person) => person.requests)
      .find((ask) => Math.abs(Date.parse(ask.ends_at) - pressed) < 60_000) ?? null;
  }, [weeks, clock]);
  const locations = useMemo(() => new Map(weeks.flatMap((week) => week.locations).map((item) => [item.id, item])), [weeks]);
  const settingsFor = useCallback((locationId: string): ReminderMinutes => {
    const item = locations.get(locationId);
    return { clockIn: item?.clock_in_reminder_minutes ?? 15, clockOut: item?.clock_out_reminder_minutes ?? 10 };
  }, [locations]);
  const timezoneOf = useCallback((locationId: string) => locations.get(locationId)?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, [locations]);

  async function run<T>(step: () => Promise<T>): Promise<T | undefined> {
    setBusy(true); setError(null);
    try { return await step(); }
    catch (problem) { setError(problem instanceof Error ? problem.message : "That did not work. Try again."); await refresh(); return undefined; }
    finally { setBusy(false); setNow(Date.now()); }
  }
  async function act(action: string, startedAt: string | null = null, target: ServerClock | null = clock): Promise<ServerClock | null> {
    if (target === null) return null;
    const result = await apiSend<{ clock: ServerClock | null }>(`/api/v1/me/clock/${target.id}`, "POST",
      { action, expected_version: target.version, started_at: startedAt }, idempotencyKey(`clock-${action}`));
    setClock(result.clock);
    return result.clock;
  }

  /** Clock in starts now; an earlier start is asked for with askEarlier (owner, 23 Dec 2026). */
  const clockIn = (target: { readonly kind: "shift" | "coverage"; readonly id: string; readonly locationId: string }) => run(async () => {
    const result = await apiSend<{ clock: ServerClock }>("/api/v1/me/clock", "POST",
      { location_id: target.locationId, kind: target.kind, source_id: target.id, started_at: null }, idempotencyKey("clock-in"));
    setClock(result.clock);
    return result.clock;
  });
  const breakStart = () => run(() => act("break_start"));
  const breakEnd = () => run(() => act("break_end"));
  const adjustStart = (startedAt: string) => run(() => act("adjust_start", startedAt));
  const discard = (reason: string) => run(async () => {
    if (clock === null) return;
    await apiSend(`/api/v1/me/clock/${clock.id}/discard`, "POST", { expected_version: clock.version, reason }, idempotencyKey("clock-discard"));
    setClock(null);
    await refresh();
    return true;
  });
  /** Time worked before Clock in was pressed: a request, paid only once a manager or the owner approves it. */
  const askEarlier = (target: ServerClock, startsAt: string, reason: string) => run(async () => {
    // A start moved later goes back to the press first, so the request and the clock meet.
    if (Date.parse(target.started_at) > Date.parse(target.pressed_at)) await act("adjust_start", target.pressed_at, target);
    await apiSend("/api/v1/me/unscheduled-work", "POST", { employee_location_id: target.employee_location_id, starts_at: startsAt,
      ends_at: target.pressed_at, breaks: [], reason }, idempotencyKey("earlier-start"));
    await refresh();
    return true;
  });

  /** Clock out and save the time. Returns the extra minutes (before the shift, after its end) the person may ask for. */
  const clockOut = () => run(async (): Promise<readonly ExtraTime[]> => {
    const stopped = clock?.stopped_at ? clock : await act("stop");
    if (stopped === null || stopped.stopped_at === null) return [];
    const key = `clock-${stopped.id}`, breaks = stopped.breaks.map((item) => ({ starts_at: item.starts_at, ends_at: item.ends_at }));
    const extras: ExtraTime[] = [];
    if (stopped.kind === "coverage") {
      await apiSend("/api/v1/me/unscheduled-work", "POST", { employee_location_id: stopped.employee_location_id, starts_at: stopped.started_at,
        ends_at: stopped.stopped_at, breaks, reason: "Worked under temporary coverage (clocked in and out)." }, key);
    } else {
      const record = shiftRecordFromClock(stopped);
      if (record === null) throw new Error("There is no shift time to save yet. Discard this clock if you clocked in by mistake.");
      await apiSend("/api/v1/me/time-logs", "POST", { employee_location_id: stopped.employee_location_id, shift_assignment_id: stopped.source_id,
        starts_at: record.startsAt, ends_at: record.endsAt, breaks: record.breaks, notes: "" }, key);
      if (record.early) extras.push({ employeeLocationId: stopped.employee_location_id, ...record.early, why: "early" });
      if (record.after) extras.push({ employeeLocationId: stopped.employee_location_id, ...record.after, why: "after" });
    }
    await act("finish", null, stopped);
    await refresh();
    return extras;
  });
  const askExtra = (extra: ExtraTime, reason: string) => run(async () => {
    await apiSend("/api/v1/me/unscheduled-work", "POST", { employee_location_id: extra.employeeLocationId, starts_at: extra.startsAt,
      ends_at: extra.endsAt, breaks: [], reason }, idempotencyKey("extra-time"));
    await refresh();
    return true;
  });

  return { now, clock, shifts, auto, coverage, loaded, busy, error, setError, refresh, settingsFor, timezoneOf,
    clockIn, breakStart, breakEnd, adjustStart, askEarlier, earlierAsked, discard, clockOut, askExtra };
}
export type WorkClockControls = ReturnType<typeof useWorkClock>;
