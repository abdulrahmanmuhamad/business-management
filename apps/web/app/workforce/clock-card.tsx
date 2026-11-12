"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useToast } from "../toast";
import { apiGet, apiSend, idempotencyKey, type ApiRecord } from "../module-client-utils";
import { storeTimeInput, storeTimeText } from "../../lib/pnc-review-form";
import { locationLocalDateTimeToInstant } from "../../lib/location-local-time";
import { clockCoverage, clockShifts, nextShift, runningShift } from "../../lib/work-clock";

interface ClockCardProps {
  readonly employeeLocationId: string;
  readonly locationId: string;
  readonly timezone: string;
  readonly assignments: readonly ApiRecord[];
  readonly onSaved: () => Promise<void>;
}

interface ServerClock {
  readonly id: string;
  readonly version: number;
  readonly location_id: string;
  readonly location_name: string | null;
  readonly employee_location_id: string;
  readonly kind: "shift" | "coverage";
  readonly source_id: string;
  readonly source_starts_at: string;
  readonly source_ends_at: string;
  readonly started_at: string;
  readonly break_started_at: string | null;
  readonly breaks: readonly { readonly starts_at: string; readonly ends_at: string }[];
  readonly stopped_at: string | null;
}

const currentTime = (): number => Date.now();

/**
 * Clock in / Clock out for the shift (or temporary coverage) running now. The running clock is kept on the server
 * (migration 130): it survives a phone change and managers see who is clocked in. The start time can be changed
 * before Clock out. Shift time is saved as a time record; coverage time goes to a manager as an unscheduled-work request.
 */
export function ClockCard({ locationId, timezone, assignments, onSaved }: ClockCardProps) {
  const [now, setNow] = useState<number>(() => currentTime());
  const [clock, setClock] = useState<ServerClock | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [message, setMessage] = useState<{ tone: "error" | "success"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [editingStart, setEditingStart] = useState(false);
  const toast = useToast();
  const [coverageItems, setCoverageItems] = useState<readonly ApiRecord[]>([]);
  const shifts = useMemo(() => [...clockShifts(assignments, locationId), ...clockCoverage(coverageItems, locationId)], [assignments, coverageItems, locationId]);

  const refresh = useCallback(async () => {
    try { const result = await apiGet<{ clock: ServerClock | null }>("/api/v1/me/clock"); setClock(result.clock); }
    catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "Your clock could not be read." }); }
    finally { setLoaded(true); }
  }, []);
  useEffect(() => {
    let live = true;
    void apiGet<{ items?: ApiRecord[] }>("/api/v1/me/coverage-grants?limit=100")
      .then((page) => { if (live) setCoverageItems(page.items ?? []); })
      .catch(() => { /* no coverage list: shifts still work */ });
    const first = window.setTimeout(() => void refresh(), 0);
    return () => { live = false; window.clearTimeout(first); };
  }, [refresh]);
  useEffect(() => {
    const handle = window.setInterval(() => setNow(currentTime()), 15000);
    return () => window.clearInterval(handle);
  }, []);

  const running = runningShift(shifts, now);
  const upcoming = nextShift(shifts, now);

  async function act(action: string, startedAt: string | null = null, target: ServerClock | null = clock): Promise<ServerClock | null> {
    if (target === null) return null;
    const result = await apiSend<{ clock: ServerClock | null }>(`/api/v1/me/clock/${target.id}`, "POST",
      { action, expected_version: target.version, started_at: startedAt }, idempotencyKey(`clock-${action}`));
    setClock(result.clock);
    return result.clock;
  }
  async function run(step: () => Promise<unknown>) {
    setBusy(true); setMessage(null);
    try { await step(); }
    catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "That did not work. Try again." }); await refresh(); }
    finally { setBusy(false); }
  }
  function readStart(form: HTMLFormElement): string | null | undefined {
    const value = String(new FormData(form).get("started_at") ?? "").trim();
    if (value === "") return null;
    const result = locationLocalDateTimeToInstant(value, timezone);
    if (!result.ok) { setMessage({ tone: "error", text: "Enter a valid start time." }); return undefined; }
    return result.instant;
  }

  const start = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (running === null) return setMessage({ tone: "error", text: "Clock in is open only during your shift." });
    const startedAt = readStart(event.currentTarget); if (startedAt === undefined) return;
    void run(async () => {
      const result = await apiSend<{ clock: ServerClock }>("/api/v1/me/clock", "POST",
        { location_id: locationId, kind: running.kind, source_id: running.id, started_at: startedAt }, idempotencyKey("clock-in"));
      setClock(result.clock); setEditingStart(false);
    });
  };
  const adjust = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const startedAt = readStart(event.currentTarget); if (startedAt === undefined || startedAt === null) return;
    void run(async () => { await act("adjust_start", startedAt); setEditingStart(false); toast.success("Start time changed."); });
  };

  // Clock out: the server fixes the end (now or the shift end), then the time is saved with the normal rules.
  const finish = () => void run(async () => {
    const stopped = clock?.stopped_at ? clock : await act("stop");
    if (stopped === null || stopped.stopped_at === null) return;
    const breaks = stopped.breaks.map((item) => ({ starts_at: item.starts_at, ends_at: item.ends_at }));
    const key = `clock-${stopped.id}`;
    if (stopped.kind === "coverage") {
      await apiSend("/api/v1/me/unscheduled-work", "POST", { employee_location_id: stopped.employee_location_id, starts_at: stopped.started_at,
        ends_at: stopped.stopped_at, breaks, reason: "Worked under temporary coverage (clocked in and out)." }, key);
    } else {
      await apiSend("/api/v1/me/time-logs", "POST", { employee_location_id: stopped.employee_location_id, shift_assignment_id: stopped.source_id,
        starts_at: stopped.started_at, ends_at: stopped.stopped_at, breaks, notes: "" }, key);
    }
    const endedAtShiftEnd = Date.parse(stopped.stopped_at) >= Date.parse(stopped.source_ends_at);
    await act("finish", null, stopped);
    await onSaved();
    toast.success(stopped.kind === "coverage" ? "Clocked out. Your coverage time was sent to a manager for approval."
      : endedAtShiftEnd ? "Time saved up to the end of your shift. Request any extra time under Record extra hours." : "Clocked out. Your time is saved.");
  });

  const onBreak = clock?.break_started_at != null;
  const elsewhere = clock !== null && clock.location_id !== locationId;
  return (
    <section className="module-card module-form" aria-labelledby="clock-heading">
      <h2 id="clock-heading">Clock in / Clock out</h2>
      {!loaded ? <p className="field-note">Checking your clock…</p> : elsewhere ? (
        <p className="field-note">You are clocked in at {clock.location_name ?? "another location"} since {storeTimeText(clock.started_at, timezone)}. Clock out there first.</p>
      ) : clock === null ? (
        <form onSubmit={start} className="module-stack">
          <p className="field-note">{running !== null
            ? `${running.kind === "coverage" ? "Your temporary coverage" : "Your shift"} is on now (until ${storeTimeText(running.endsAt, timezone)}).`
            : upcoming !== null ? `Clock in opens when your ${upcoming.kind === "coverage" ? "coverage" : "shift"} starts: ${storeTimeText(upcoming.startsAt, timezone)}.`
              : "You have no published shift or coverage to clock in to right now."}</p>
          {running !== null && editingStart && <label className="form-field"><span>I started at</span>
            <input name="started_at" type="datetime-local" defaultValue={storeTimeInput(running.startsAt, timezone)} /></label>}
          <div className="module-toolbar">
            <button className="module-button" type="submit" disabled={running === null || busy}>Clock in</button>
            {running !== null && !editingStart && <button className="module-button module-button--secondary" type="button" onClick={() => setEditingStart(true)}>I started earlier</button>}
          </div>
        </form>
      ) : (
        <>
          <p className="field-note">{clock.stopped_at ? `Clocked out at ${storeTimeText(clock.stopped_at, timezone)}. Your time is not saved yet.`
            : `${onBreak ? "On break since " : "Clocked in since "}${storeTimeText(onBreak ? clock.break_started_at : clock.started_at, timezone)}.`}
            {clock.breaks.length > 0 ? ` Breaks taken: ${clock.breaks.length}.` : ""}</p>
          {editingStart && !clock.stopped_at ? (
            <form onSubmit={adjust} className="module-stack" aria-label="Change start time">
              <label className="form-field"><span>Start time</span><input name="started_at" type="datetime-local" required defaultValue={storeTimeInput(clock.started_at, timezone)} /></label>
              <p className="field-note">Between the start of your shift ({storeTimeText(clock.source_starts_at, timezone)}) and now.</p>
              <div className="module-toolbar"><button className="module-button" type="submit" disabled={busy}>Save start time</button>
                <button className="module-button module-button--secondary" type="button" onClick={() => setEditingStart(false)}>Cancel</button></div>
            </form>
          ) : null}
          <div className="module-toolbar">
            {!clock.stopped_at && (onBreak
              ? <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => void run(() => act("break_end"))}>End break</button>
              : <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => void run(() => act("break_start"))}>Start break</button>)}
            {!clock.stopped_at && !editingStart && <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => setEditingStart(true)}>Change start time</button>}
            <button className="module-button" type="button" disabled={busy} onClick={finish}>{clock.stopped_at ? "Save my time" : "Clock out"}</button>
            {clock.stopped_at && <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => void run(() => act("cancel"))}>Discard this clock</button>}
          </div>
        </>
      )}
      {message !== null && <p className={`module-message module-message--${message.tone}`} role={message.tone === "error" ? "alert" : "status"}>{message.text}</p>}
      <p className="field-note">Your clock is kept on the server, so you can finish on any device.</p>
    </section>
  );
}
