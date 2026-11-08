"use client";

import { useEffect, useMemo, useState } from "react";
import { useToast } from "../toast";
import { apiGet, apiSend, idempotencyKey, type ApiRecord } from "../module-client-utils";
import { storeTimeText } from "../../lib/pnc-review-form";
import {
  clockCoverage, clockIn, clockOut, clockShifts, endBreak, loadClock, nextShift, runningShift, saveClock, startBreak, type ClockState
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
  shift_missing: "Your shift or coverage is no longer active. Ask a manager, or use Own Unscheduled Work below."
} as const;

const currentTime = (): number => Date.now();

/**
 * Clock in / Clock out for the shift (or temporary coverage) running now. Breaks and the finished record stay inside it.
 * Shift time is saved as a time record; coverage time goes to a manager as an unscheduled-work request.
 */
export function ClockCard({ employeeLocationId, locationId, timezone, assignments, onSaved }: ClockCardProps) {
  const [now, setNow] = useState<number>(() => currentTime());
  const [state, setState] = useState<ClockState | null>(null);
  const [message, setMessage] = useState<{ tone: "error" | "success"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const [coverageItems, setCoverageItems] = useState<readonly ApiRecord[]>([]);
  const shifts = useMemo(() => [...clockShifts(assignments, locationId), ...clockCoverage(coverageItems, locationId)], [assignments, coverageItems, locationId]);

  useEffect(() => {
    let live = true;
    void apiGet<{ items?: ApiRecord[] }>("/api/v1/me/coverage-grants?limit=100")
      .then((page) => { if (live) setCoverageItems(page.items ?? []); })
      .catch(() => { /* no coverage list: shifts still work */ });
    return () => { live = false; };
  }, []);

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
      const breaks = result.breaks.map((item) => ({ starts_at: item.startsAt, ends_at: item.endsAt }));
      if (state.kind === "coverage") {
        await apiSend("/api/v1/me/unscheduled-work", "POST", {
          employee_location_id: employeeLocationId, starts_at: result.startsAt, ends_at: result.endsAt, breaks,
          reason: "Worked under temporary coverage (clocked in and out)."
        }, idempotencyKey("clock-out-coverage"));
      } else {
        await apiSend("/api/v1/me/time-logs", "POST", {
          employee_location_id: employeeLocationId, shift_assignment_id: state.shiftId, starts_at: result.startsAt, ends_at: result.endsAt, breaks, notes: ""
        }, idempotencyKey("clock-out"));
      }
      update(null);
      await onSaved();
      toast.success(state.kind === "coverage"
        ? "Clocked out. Your coverage time was sent to a manager for approval."
        : result.endedAtShiftEnd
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
            ? `${running.kind === "coverage" ? "Your temporary coverage" : "Your shift"} is on now (until ${storeTimeText(running.endsAt, timezone)}).`
            : upcoming !== null ? `Clock in opens when your ${upcoming.kind === "coverage" ? "coverage" : "shift"} starts: ${storeTimeText(upcoming.startsAt, timezone)}.`
              : "You have no published shift or coverage to clock in to right now."}</p>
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
      <p className="field-note">Shift time is saved as a work record; coverage time goes to a manager for approval. It does not prove where you were.</p>
    </section>
  );
}
