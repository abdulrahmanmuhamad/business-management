"use client";

import { useEffect, useMemo, useState } from "react";
import { useToast } from "../toast";
import { apiSend, idempotencyKey, type ApiRecord } from "../module-client-utils";
import { storeTimeText } from "../../lib/pnc-review-form";
import {
  clockIn, clockOut, clockShifts, endBreak, loadClock, nextShift, runningShift, saveClock, startBreak, type ClockState
} from "../../lib/work-clock";

interface ClockCardProps {
  readonly employeeLocationId: string;
  readonly locationId: string;
  readonly timezone: string;
  readonly assignments: readonly ApiRecord[];
  readonly onSaved: () => Promise<void>;
}

const problems = {
  too_short: "You just clocked in. Wait a moment, then clock out.",
  shift_missing: "Your shift is no longer published. Ask a manager, or use Own Unscheduled Work below."
} as const;

const currentTime = (): number => Date.now();

/** Clock in / Clock out for the shift running now. Breaks and the finished record stay inside that shift. */
export function ClockCard({ employeeLocationId, locationId, timezone, assignments, onSaved }: ClockCardProps) {
  const [now, setNow] = useState<number>(() => currentTime());
  const [state, setState] = useState<ClockState | null>(null);
  const [message, setMessage] = useState<{ tone: "error" | "success"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const shifts = useMemo(() => clockShifts(assignments, locationId), [assignments, locationId]);

  useEffect(() => {
    const handle = window.setTimeout(() => setState(loadClock(window.localStorage, employeeLocationId)), 0);
    return () => window.clearTimeout(handle);
  }, [employeeLocationId]);
  useEffect(() => {
    const handle = window.setInterval(() => setNow(currentTime()), 15000);
    return () => window.clearInterval(handle);
  }, []);

  const update = (next: ClockState | null) => { setState(next); saveClock(window.localStorage, next, employeeLocationId); };
  const running = runningShift(shifts, now);
  const upcoming = nextShift(shifts, now);
  const clockedShift = state === null ? null : shifts.find((shift) => shift.id === state.shiftId) ?? null;

  function start() {
    setMessage(null);
    const next = running === null ? null : clockIn(running, employeeLocationId, currentTime());
    if (next === null) return setMessage({ tone: "error", text: "Clock in is open only during your shift." });
    update(next);
  }

  async function finish() {
    if (state === null) return;
    setMessage(null);
    const result = clockOut(state, clockedShift, currentTime());
    if (!result.ok) return setMessage({ tone: "error", text: problems[result.reason] });
    setBusy(true);
    try {
      await apiSend("/api/v1/me/time-logs", "POST", {
        employee_location_id: employeeLocationId,
        shift_assignment_id: state.shiftId,
        starts_at: result.startsAt,
        ends_at: result.endsAt,
        breaks: result.breaks.map((item) => ({ starts_at: item.startsAt, ends_at: item.endsAt })),
        notes: ""
      }, idempotencyKey("clock-out"));
      update(null);
      await onSaved();
      toast.success(result.endedAtShiftEnd
        ? "Time saved up to the end of your shift. Request any extra time under Own Unscheduled Work."
        : "Clocked out. Your time is saved.");
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Your time was not saved. Your clock is still running; try again." });
    } finally { setBusy(false); }
  }

  const onBreak = state?.breakStartedAt != null;
  return (
    <section className="module-card module-form" aria-labelledby="clock-heading">
      <h2 id="clock-heading">Clock in / Clock out</h2>
      {state === null ? (
        <>
          <p className="field-note">{running !== null
            ? `Your shift is on now (until ${storeTimeText(running.endsAt, timezone)}).`
            : upcoming !== null ? `Clock in opens when your shift starts: ${storeTimeText(upcoming.startsAt, timezone)}.`
              : "You have no published shift to clock in to right now."}</p>
          <button className="module-button" type="button" disabled={running === null || busy} onClick={start}>Clock in</button>
        </>
      ) : (
        <>
          <p className="field-note">{onBreak ? "On break since " : "Clocked in since "}{storeTimeText(onBreak ? state.breakStartedAt : state.startedAt, timezone)}.
            {state.breaks.length > 0 ? ` Breaks taken: ${state.breaks.length}.` : ""}</p>
          <div className="module-toolbar">
            {onBreak
              ? <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => update(endBreak(state, currentTime()))}>End break</button>
              : <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => update(startBreak(state, currentTime()))}>Start break</button>}
            <button className="module-button" type="button" disabled={busy} onClick={() => void finish()}>Clock out</button>
          </div>
        </>
      )}
      {message !== null && <p className={`module-message module-message--${message.tone}`} role={message.tone === "error" ? "alert" : "status"}>{message.text}</p>}
      <p className="field-note">Your time is saved as a work record for your shift. It does not prove where you were.</p>
    </section>
  );
}
