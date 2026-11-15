"use client";

import { useState } from "react";
import { useToast } from "../toast";
import { clockReminder, type PlannedShift } from "../../lib/work-clock";
import { clockTime, duration, ExtraTimeAsk } from "./clock-panel";
import { useWorkClock, type ExtraTime } from "./use-work-clock";

/**
 * The card at the top of My day (owner, 14 Nov 2026): clock in from the location's reminder minutes before the shift,
 * a late reminder once it started, clock out from the reminder minutes before it ends, and "still clocked in" after.
 */
export function ClockReminder() {
  const controls = useWorkClock();
  const toast = useToast();
  const [extras, setExtras] = useState<readonly ExtraTime[]>([]);
  const { now, clock, shifts, busy, error } = controls;
  const reminder = controls.loaded ? clockReminder(shifts, clock, now, controls.settingsFor) : null;
  const tz = clock ? controls.timezoneOf(clock.location_id) : reminder && "shift" in reminder ? reminder.shift.timezone : "UTC";
  const clockIn = (shift: PlannedShift) => void controls.clockIn({ kind: "shift", id: shift.id, locationId: shift.locationId });
  const clockOut = async () => {
    const coverageClock = clock?.kind === "coverage";
    const result = await controls.clockOut();
    if (result === undefined) return;
    toast.success(coverageClock ? "Clocked out. Your coverage time was sent to a manager for approval." : "Clocked out. Your time is saved.");
    setExtras(result);
  };
  if (extras.length > 0) return <section className="clock-reminder clock-reminder--quiet" aria-label="Extra time"><ExtraTimeAsk extras={extras} controls={controls} onDone={() => setExtras([])} /></section>;
  if (reminder === null) return error ? <p className="field-note" role="alert">{error}</p> : null;
  const where = clock?.location_name ?? ("shift" in reminder ? reminder.shift.locationName : "");
  const view = {
    clock_in_soon: { tone: "", title: "shift" in reminder ? `Your shift starts at ${clockTime(reminder.shift.startsAt, tz)}` : "", line: `${where} · in ${reminder.minutes} min` },
    late: { tone: " clock-reminder--late", title: "shift" in reminder ? `Your shift started at ${clockTime(reminder.shift.startsAt, tz)}` : "", line: `You haven't clocked in yet · ${reminder.minutes} min late` },
    on_shift: { tone: " clock-reminder--quiet", title: "endsAt" in reminder ? `On shift until ${clockTime(reminder.endsAt, tz)}` : "", line: `${where} · since ${clockTime(clock?.started_at, tz)} · ${duration(reminder.minutes * 60)}` },
    clock_out_soon: { tone: "", title: "endsAt" in reminder ? `Your shift ends at ${clockTime(reminder.endsAt, tz)}` : "", line: `On shift since ${clockTime(clock?.started_at, tz)} · ${duration((now - Date.parse(clock?.started_at ?? "")) / 1000)}` },
    still_clocked_in: { tone: " clock-reminder--over", title: "You're still clocked in", line: "endsAt" in reminder ? `Your shift ended at ${clockTime(reminder.endsAt, tz)}, ${duration(reminder.minutes * 60)} ago. Time after it needs an extra-time request.` : "" }
  }[reminder.kind];
  const onBreak = clock?.break_started_at != null;
  return <section className={`clock-reminder${view.tone}`} aria-label="Clock reminder">
    <strong className="clock-reminder__title">{view.title}</strong>
    <span>{view.line}</span>
    <div className="clock-reminder__actions">
      {(reminder.kind === "clock_in_soon" || reminder.kind === "late") &&
        <button type="button" className="clock-reminder__main" disabled={busy} onClick={() => clockIn(reminder.shift)}>{reminder.kind === "late" ? "Clock in now" : "Clock in"}</button>}
      {(reminder.kind === "on_shift" || reminder.kind === "clock_out_soon") && <>
        <button type="button" className="clock-reminder__ghost" disabled={busy} onClick={() => void (onBreak ? controls.breakEnd() : controls.breakStart())}>{onBreak ? "End break" : "Break"}</button>
        <button type="button" className="clock-reminder__main" disabled={busy} onClick={() => void clockOut()}>Clock out</button>
      </>}
      {reminder.kind === "still_clocked_in" && <button type="button" className="clock-reminder__main" disabled={busy} onClick={() => void clockOut()}>Clock out</button>}
    </div>
    {error && <p className="clock-reminder__error" role="alert">{error}</p>}
  </section>;
}
