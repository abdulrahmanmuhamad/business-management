"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useToast } from "../toast";
import { KeptForm, forgetKept, formScopeKey, unsavedForms } from "../form-session";
import { locationLocalDateTimeToInstant } from "../../lib/location-local-time";
import { storeTimeInput } from "../../lib/pnc-review-form";
import { clockableShift, EARLY_CLOCK_IN_MS } from "../../lib/work-clock";
import type { ExtraTime, WorkClockControls } from "./use-work-clock";

/** "7:00 AM" in the location's time zone. */
export function clockTime(value: string | null | undefined, timezone: string): string {
  if (!value) return "";
  try { return new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit" }).format(new Date(value)); }
  catch { return new Date(value).toLocaleTimeString(); }
}
/** "8h 5m", "45m", "0m". */
export function duration(seconds: number | string): string {
  const total = Math.max(0, Math.floor(Number(seconds) || 0)), h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60);
  return h === 0 ? `${m}m` : `${h}h${m ? ` ${m}m` : ""}`;
}

/** After clock-out (or an early clock-in): ask for the minutes outside the shift as extra time, with a reason. */
export function ExtraTimeAsk({ extras, controls, onDone, locationId = "" }: { readonly extras: readonly ExtraTime[]; readonly controls: WorkClockControls; readonly onDone: () => void; readonly locationId?: string }) {
  const toast = useToast();
  const [open, setOpen] = useState<ExtraTime | null>(null);
  const [left, setLeft] = useState(extras);
  if (left.length === 0) return null;
  const label = (extra: ExtraTime) => `${duration((Date.parse(extra.endsAt) - Date.parse(extra.startsAt)) / 1000)} ${extra.why === "early" ? "before your shift" : "after your shift"}`;
  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (open === null) return;
    const reason = String(new FormData(event.currentTarget).get("reason") ?? "").trim();
    if (reason === "") return;
    if (await controls.askExtra(open, reason)) {
      toast.success("Sent to a manager for approval.");
      const rest = left.filter((item) => item !== open); setLeft(rest); setOpen(null);
      if (rest.length === 0) onDone();
    }
  };
  return <div className="clock-extra" role="group" aria-label="Extra time">
    {left.map((extra) => open === extra
      ? <KeptForm key={extra.why} kind="clock.extra-reason" record={`${extra.why}-${extra.startsAt}`} locationId={locationId} label="Extra time reason" className="module-stack" onSubmit={(event) => void send(event)}>
          <label className="form-field"><span>Why did you work {label(extra)}?</span>
            <input name="reason" required maxLength={400} defaultValue={extra.why === "early" ? "Came in early" : "Stayed after my shift"} /></label>
          <div className="module-toolbar"><button type="submit" className="module-button" disabled={controls.busy}>Send for approval</button>
            <button type="button" className="module-button module-button--secondary" onClick={() => { forgetKept(`clock.extra-reason:${extra.why}-${extra.startsAt}`, { locationId }, false); setOpen(null); }}>Cancel</button></div>
        </KeptForm>
      : <div key={extra.why} className="clock-extra__row"><span>You worked {label(extra)}. It is paid only if a manager approves it.</span>
          <div className="module-toolbar"><button type="button" className="module-button" onClick={() => setOpen(extra)}>Ask for it</button>
            <button type="button" className="module-button module-button--secondary" onClick={() => { const rest = left.filter((item) => item !== extra); setLeft(rest); if (rest.length === 0) onDone(); }}>No thanks</button></div>
        </div>)}
  </div>;
}

/** The big clock card at the top of My hours. */
export function ClockPanel({ controls }: { readonly controls: WorkClockControls }) {
  const toast = useToast();
  const { now, clock, shifts, coverage, loaded, busy, error } = controls;
  // FX-06: an unsaved start-time edit reopens with its typing when the person comes back.
  const keptStart = (kind: string, locationId: string) => unsavedForms().some((item) => item.key === formScopeKey(`${kind}:new`, { locationId }));
  const [editing, setEditing] = useState(false);
  const [extras, setExtras] = useState<readonly ExtraTime[]>([]);
  const target = clockableShift(shifts, now);
  // FX-06: once the clock and shifts are known, an unsaved start-time edit reopens with its typing (the panel mounts before
  // they load, so this cannot be decided at mount).
  const reopened = useRef(false);
  useEffect(() => {
    if (!loaded || reopened.current) return;
    reopened.current = true;
    const kept = clock !== null ? keptStart("clock.start-change", clock.location_id) : keptStart("clock.start-earlier", target?.locationId ?? coverage.find((item) => Date.parse(item.startsAt) <= now && now < Date.parse(item.endsAt))?.locationId ?? "");
    if (kept) queueMicrotask(() => setEditing(true));
  }, [loaded, clock, target, coverage, now]);
  const runningCoverage = coverage.find((item) => Date.parse(item.startsAt) <= now && now < Date.parse(item.endsAt)) ?? null;
  const upcoming = shifts.find((shift) => !shift.recorded && Date.parse(shift.startsAt) - EARLY_CLOCK_IN_MS > now) ?? null;
  const tz = clock ? controls.timezoneOf(clock.location_id) : target?.timezone ?? upcoming?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const onBreak = clock?.break_started_at != null;
  const source = () => target ? { kind: "shift" as const, id: target.id, locationId: target.locationId } : { kind: "coverage" as const, id: runningCoverage?.id ?? "", locationId: runningCoverage?.locationId ?? "" };

  const readStart = (form: HTMLFormElement) => {
    const value = String(new FormData(form).get("started_at") ?? "").trim();
    const result = locationLocalDateTimeToInstant(value, tz);
    if (!result.ok) { controls.setError("Enter a valid start time."); return null; }
    return result.instant;
  };
  const clockOut = async () => {
    const coverageClock = clock?.kind === "coverage";
    const result = await controls.clockOut();
    if (result === undefined) return;
    toast.success(coverageClock ? "Clocked out. Your coverage time was sent to a manager for approval." : "Clocked out. Your time is saved.");
    setExtras(result);
  };

  return <section className="clock-panel" aria-label="Clock in / Clock out">
    {!loaded ? <p>Checking your clock…</p> : clock !== null ? <>
      <h2>{clock.location_name ?? "Your shift"} · {clock.kind === "coverage" ? "coverage" : "shift"} {clockTime(clock.source_starts_at, tz)} – {clockTime(clock.source_ends_at, tz)}</h2>
      <strong className="clock-panel__big">{clock.stopped_at ? `Clocked out at ${clockTime(clock.stopped_at, tz)}` : onBreak ? `On break since ${clockTime(clock.break_started_at, tz)}`
        : now >= Date.parse(clock.source_ends_at) ? "Your shift has ended" : `On shift · ${duration((now - Date.parse(clock.started_at)) / 1000)}`}</strong>
      {Date.parse(clock.started_at) < Date.parse(clock.source_starts_at) && !clock.stopped_at &&
        <p>Clocked in {clockTime(clock.started_at, tz)}, {duration((Date.parse(clock.source_starts_at) - Date.parse(clock.started_at)) / 1000)} before your shift. Pay counts from {clockTime(clock.source_starts_at, tz)}; you can ask for the early minutes when you clock out.</p>}
      {!clock.stopped_at && now >= Date.parse(clock.source_ends_at) && <p>Time after {clockTime(clock.source_ends_at, tz)} is paid only if a manager approves it. Clock out, then ask for it.</p>}
      {clock.stopped_at && <p>Your time is not saved yet.</p>}
      {editing && !clock.stopped_at ? <KeptForm kind="clock.start-change" locationId={clock.location_id} label="Clock start time" className="clock-panel__edit" aria-label="Change start time" onSubmit={(event) => { event.preventDefault(); const value = readStart(event.currentTarget); if (value) void controls.adjustStart(value).then((done) => { if (done !== undefined) { setEditing(false); toast.success("Start time changed."); } }); }}>
        <label className="form-field"><span>I started at</span><input name="started_at" type="datetime-local" required defaultValue={storeTimeInput(clock.started_at, tz)} /></label>
        <div className="module-toolbar"><button type="submit" className="module-button" disabled={busy}>Save start time</button><button type="button" className="module-button module-button--secondary" onClick={() => { forgetKept("clock.start-change:new", { locationId: clock.location_id }, false); setEditing(false); }}>Cancel</button></div>
      </KeptForm> : null}
      <div className="clock-panel__actions">
        {!clock.stopped_at && now < Date.parse(clock.source_ends_at) && now >= Date.parse(clock.source_starts_at) && <button type="button" className="clock-panel__ghost" disabled={busy} onClick={() => void (onBreak ? controls.breakEnd() : controls.breakStart())}>{onBreak ? "End break" : "Start break"}</button>}
        <button type="button" className="clock-panel__main" disabled={busy} onClick={() => void clockOut()}>{clock.stopped_at ? "Save my time" : "Clock out"}</button>
      </div>
      <div className="clock-panel__links">
        {!clock.stopped_at && !editing && <button type="button" className="text-link" onClick={() => setEditing(true)}>Change start time</button>}
        <button type="button" className="text-link" disabled={busy} onClick={() => void controls.discard()}>Discard this clock</button>
      </div>
    </> : <>
      <h2>{target ? `${target.locationName} · shift ${clockTime(target.startsAt, target.timezone)} – ${clockTime(target.endsAt, target.timezone)}`
        : runningCoverage ? "Your temporary coverage is on now" : "Clock in / Clock out"}</h2>
      <strong className="clock-panel__big">{target ? (now < Date.parse(target.startsAt) ? `Starts in ${duration((Date.parse(target.startsAt) - now) / 1000)}` : `Started ${duration((now - Date.parse(target.startsAt)) / 1000)} ago`)
        : runningCoverage ? "Ready to clock in" : "Not clocked in"}</strong>
      {!target && !runningCoverage && <p>{upcoming ? `Clock in opens two hours before your next shift: ${new Intl.DateTimeFormat("en-US", { timeZone: upcoming.timezone, weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date(upcoming.startsAt))} at ${upcoming.locationName}.` : "You have no published shift to clock in to right now."}</p>}
      {target && now < Date.parse(target.startsAt) && <p>You can clock in early. Pay counts from {clockTime(target.startsAt, target.timezone)}; ask for the early minutes when you clock out.</p>}
      {editing && (target || runningCoverage) ? <KeptForm kind="clock.start-earlier" locationId={target?.locationId ?? runningCoverage?.locationId ?? ""} label="Clock-in start time" className="clock-panel__edit" aria-label="Clock in with an earlier start" onSubmit={(event) => { event.preventDefault(); const value = readStart(event.currentTarget); if (value) void controls.clockIn(source(), value).then(() => setEditing(false)); }}>
        <label className="form-field"><span>I started at</span><input name="started_at" type="datetime-local" required defaultValue={storeTimeInput(target?.startsAt ?? runningCoverage?.startsAt, tz)} /></label>
        <div className="module-toolbar"><button type="submit" className="module-button" disabled={busy}>Clock in</button><button type="button" className="module-button module-button--secondary" onClick={() => { forgetKept("clock.start-earlier:new", { locationId: target?.locationId ?? runningCoverage?.locationId ?? "" }, false); setEditing(false); }}>Cancel</button></div>
      </KeptForm> : <div className="clock-panel__actions">
        {(target || runningCoverage) && <button type="button" className="clock-panel__main" disabled={busy} onClick={() => void controls.clockIn(source())}>Clock in</button>}
      </div>}
      {!editing && (target || runningCoverage) && <div className="clock-panel__links"><button type="button" className="text-link" onClick={() => setEditing(true)}>I started earlier</button></div>}
    </>}
    {extras.length > 0 && <ExtraTimeAsk extras={extras} controls={controls} locationId={clock?.location_id ?? ""} onDone={() => setExtras([])} />}
    {error && <p className="clock-panel__error" role="alert">{error}</p>}
  </section>;
}
