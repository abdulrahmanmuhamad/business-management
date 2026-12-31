"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useToast } from "../toast";
import { useConfirm } from "../confirm-dialog";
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

const clockNow = () => Date.now();

/** The big clock card at the top of My hours. */
export function ClockPanel({ controls, onAsked }: { readonly controls: WorkClockControls; readonly onAsked?: () => void }) {
  const toast = useToast(), confirm = useConfirm();
  const { now, clock, shifts, coverage, loaded, busy, error } = controls;
  // FX-06: an unsaved start-time edit reopens with its typing when the person comes back.
  const keptStart = (kind: string, locationId: string) => unsavedForms().some((item) => item.key === formScopeKey(`${kind}:new`, { locationId }));
  const [editing, setEditing] = useState(false);
  // Held here so the typing survives the moment between clocking in and sending the request.
  const [startAt, setStartAt] = useState(""), [startReason, setStartReason] = useState(""), [startProblem, setStartProblem] = useState<string | null>(null);
  const [extras, setExtras] = useState<readonly ExtraTime[]>([]);
  const target = clockableShift(shifts, now);
  // FX-06: once the clock and shifts are known, an unsaved start-time edit reopens with its typing (the panel mounts before
  // they load, so this cannot be decided at mount).
  const reopened = useRef(false);
  useEffect(() => {
    if (!loaded || reopened.current) return;
    reopened.current = true;
    const kept = clock !== null ? keptStart("clock.start-change", clock.location_id) : keptStart("clock.start-earlier", target?.locationId ?? coverage.find((item) => Date.parse(item.startsAt) <= now && now < Date.parse(item.endsAt))?.locationId ?? "");
    if (kept) queueMicrotask(() => { setStartAt(storeTimeInput(clock ? clock.started_at : target?.startsAt, clock ? controls.timezoneOf(clock.location_id) : target?.timezone ?? "UTC")); setEditing(true); });
  }, [loaded, clock, target, coverage, now, controls]);
  const runningCoverage = coverage.find((item) => Date.parse(item.startsAt) <= now && now < Date.parse(item.endsAt)) ?? null;
  const upcoming = shifts.find((shift) => !shift.recorded && Date.parse(shift.startsAt) - EARLY_CLOCK_IN_MS > now) ?? null;
  const tz = clock ? controls.timezoneOf(clock.location_id) : target?.timezone ?? upcoming?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const onBreak = clock?.break_started_at != null;
  const source = () => target ? { kind: "shift" as const, id: target.id, locationId: target.locationId } : { kind: "coverage" as const, id: runningCoverage?.id ?? "", locationId: runningCoverage?.locationId ?? "" };

  const minute = (value: number) => Math.floor(value / 60_000);
  /** What the typed start means: before the press is a request, after it a later start, null when it cannot be read. */
  const readStart = () => {
    const result = locationLocalDateTimeToInstant(startAt, tz);
    if (!result.ok) return null;
    const at = Date.parse(result.instant), pressed = clock ? Date.parse(clock.pressed_at) : now;
    return { instant: result.instant, at, pressed, earlier: minute(at) < minute(pressed), same: minute(at) === minute(pressed) };
  };
  const openStart = () => {
    setStartAt(storeTimeInput(clock ? clock.started_at : target?.startsAt ?? runningCoverage?.startsAt, tz)); setStartReason(""); setStartProblem(null); setEditing(true);
  };
  const closeStart = () => { setEditing(false); setStartProblem(null); };
  const saveStart = async () => {
    const wanted = readStart();
    setStartProblem(null);
    if (wanted === null) { setStartProblem("Enter a valid start time."); return; }
    if (wanted.at > clockNow()) { setStartProblem("The start can't be later than now."); return; }
    if (!wanted.earlier) {
      if (clock === null) { setStartProblem("That is not earlier than now. Press Clock in instead."); return; }
      if (await controls.adjustStart(wanted.same ? clock.pressed_at : wanted.instant) !== undefined) { closeStart(); toast.success("Start time changed."); }
      return;
    }
    if (controls.earlierAsked) { setStartProblem("You already asked for an earlier start. It is waiting for a manager or the owner."); return; }
    const opens = (clock ? Date.parse(clock.source_starts_at) : Date.parse(target?.startsAt ?? runningCoverage?.startsAt ?? "")) - EARLY_CLOCK_IN_MS;
    if (wanted.at < opens) { setStartProblem("That is more than two hours before your shift. Use Ask for extra time under the week."); return; }
    if (startReason.trim() === "") { setStartProblem("Say why you are asking for an earlier start."); return; }
    const running = clock ?? await controls.clockIn(source());
    if (!running) return;
    if (await controls.askEarlier(running, wanted.instant, startReason.trim())) {
      closeStart(); onAsked?.();
      toast.success(clock === null ? "Clocked in. Your earlier start was sent for approval." : "Sent for approval.");
    }
  };
  const discard = async () => {
    if (clock === null) return;
    const worked = duration(((clock.stopped_at ? Date.parse(clock.stopped_at) : clockNow()) - Date.parse(clock.started_at)) / 1000);
    const answer = await confirm({ title: "Discard this clock?", tone: "danger", confirmLabel: "Discard it", cancelLabel: "Keep my clock", reason: { label: "Why", required: true },
      message: `This cancels the clock as if you never clocked in. The ${worked} on it will not be saved or paid. Managers and the owner can see that you discarded it, and why.` });
    if (answer.confirmed && await controls.discard(answer.reason)) { closeStart(); toast.success("Clock discarded."); }
  };
  const clockOut = async () => {
    const coverageClock = clock?.kind === "coverage";
    const result = await controls.clockOut();
    if (result === undefined) return;
    toast.success(coverageClock ? "Clocked out. Your coverage time was sent to a manager for approval." : "Clocked out. Your time is saved.");
    setExtras(result);
  };

  const wanted = editing ? readStart() : null, asks = wanted?.earlier === true;
  const startForm = <KeptForm key={clock ? "change" : "earlier"} kind={clock ? "clock.start-change" : "clock.start-earlier"} locationId={clock?.location_id ?? source().locationId}
    label={clock ? "Clock start time" : "Clock-in start time"} className="clock-start" aria-label={clock ? "Change start time" : "Clock in with an earlier start"}
    onSubmit={(event) => { event.preventDefault(); void saveStart(); }}>
    {clock && <p className="clock-start__pressed"><span>You pressed Clock in</span><strong>{clockTime(clock.pressed_at, tz)}</strong></p>}
    <label className="form-field"><span>I started at</span><input name="started_at" type="datetime-local" required value={startAt} onChange={(event) => setStartAt(event.target.value)} /></label>
    {asks && <>
      <label className="form-field"><span>Why?</span><input name="reason" maxLength={400} value={startReason} onChange={(event) => setStartReason(event.target.value)} /></label>
      <div className="clock-start__ask" aria-live="polite"><p><span>Asked, waiting</span><strong>{clockTime(wanted.instant, tz)} – {clockTime(new Date(wanted.pressed).toISOString(), tz)} · {duration((wanted.pressed - wanted.at) / 1000)}</strong></p>
        <p><span>Counted now</span><span>from {clockTime(new Date(wanted.pressed).toISOString(), tz)}</span></p></div></>}
    <p className="field-note">Your clock keeps the time you pressed. Earlier time is paid only if a manager or the owner approves it.{clock ? " A later start is saved right away." : ""}</p>
    {startProblem && <p className="clock-panel__error" role="alert">{startProblem}</p>}
    <div className="module-toolbar"><button type="submit" className="module-button" disabled={busy}>{clock === null ? "Clock in and send for approval" : asks ? "Send for approval" : "Save start time"}</button>
      <button type="button" className="module-button module-button--secondary" onClick={() => { forgetKept(clock ? "clock.start-change:new" : "clock.start-earlier:new", { locationId: clock?.location_id ?? source().locationId }, false); closeStart(); }}>Cancel</button></div>
  </KeptForm>;

  return <section className="clock-panel" aria-label="Clock in / Clock out">
    {!loaded ? <p>Checking your clock…</p> : clock !== null ? <>
      <h2>{clock.location_name ?? "Your shift"} · {clock.kind === "coverage" ? "coverage" : "shift"} {clockTime(clock.source_starts_at, tz)} – {clockTime(clock.source_ends_at, tz)}</h2>
      <strong className="clock-panel__big">{clock.stopped_at ? `Clocked out at ${clockTime(clock.stopped_at, tz)}` : onBreak ? `On break since ${clockTime(clock.break_started_at, tz)}`
        : now >= Date.parse(clock.source_ends_at) ? "Your shift has ended" : `On shift · ${duration((now - Date.parse(clock.started_at)) / 1000)}`}</strong>
      {Date.parse(clock.started_at) < Date.parse(clock.source_starts_at) && !clock.stopped_at &&
        <p>Clocked in {clockTime(clock.started_at, tz)}, {duration((Date.parse(clock.source_starts_at) - Date.parse(clock.started_at)) / 1000)} before your shift. Pay counts from {clockTime(clock.source_starts_at, tz)}; you can ask for the early minutes when you clock out.</p>}
      {!clock.stopped_at && now >= Date.parse(clock.source_ends_at) && <p>Time after {clockTime(clock.source_ends_at, tz)} is paid only if a manager approves it. Clock out, then ask for it.</p>}
      {clock.stopped_at && <p>Your time is not saved yet.</p>}
      {!clock.stopped_at && <p>You pressed Clock in at {clockTime(clock.pressed_at, tz)}.{minute(Date.parse(clock.started_at)) !== minute(Date.parse(clock.pressed_at)) ? ` Your clock counts from ${clockTime(clock.started_at, tz)}.` : ""}</p>}
      {controls.earlierAsked && <p className="clock-panel__waiting"><strong>Waiting for approval: {duration((Date.parse(controls.earlierAsked.ends_at) - Date.parse(controls.earlierAsked.starts_at)) / 1000)}</strong><br />
        {clockTime(controls.earlierAsked.starts_at, tz)} – {clockTime(controls.earlierAsked.ends_at, tz)}. It is not counted yet.</p>}
      {editing && !clock.stopped_at ? startForm : null}
      <div className="clock-panel__actions">
        {!clock.stopped_at && now < Date.parse(clock.source_ends_at) && now >= Date.parse(clock.source_starts_at) && <button type="button" className="clock-panel__ghost" disabled={busy} onClick={() => void (onBreak ? controls.breakEnd() : controls.breakStart())}>{onBreak ? "End break" : "Start break"}</button>}
        <button type="button" className="clock-panel__main" disabled={busy} onClick={() => void clockOut()}>{clock.stopped_at ? "Save my time" : "Clock out"}</button>
      </div>
      <div className="clock-panel__links">
        {!clock.stopped_at && !editing && <button type="button" className="text-link" onClick={openStart}>Change start time</button>}
        <button type="button" className="text-link" disabled={busy} onClick={() => void discard()}>Discard this clock</button>
      </div>
    </> : <>
      <h2>{target ? `${target.locationName} · shift ${clockTime(target.startsAt, target.timezone)} – ${clockTime(target.endsAt, target.timezone)}`
        : runningCoverage ? "Your temporary coverage is on now" : "Clock in / Clock out"}</h2>
      <strong className="clock-panel__big">{target ? (now < Date.parse(target.startsAt) ? `Starts in ${duration((Date.parse(target.startsAt) - now) / 1000)}` : `Started ${duration((now - Date.parse(target.startsAt)) / 1000)} ago`)
        : runningCoverage ? "Ready to clock in" : !target && (controls.auto?.stores.length ?? 0) > 0 ? "No clock-in needed" : "Not clocked in"}</strong>
      {!target && !runningCoverage && (controls.auto?.stores.length ?? 0) > 0 && <p>Your hours at {controls.auto?.stores.map((store) => store.name).join(", ")} are counted from the schedule. You don’t need to clock in.</p>}
      {!target && !runningCoverage && ((controls.auto?.stores.length ?? 0) === 0 || upcoming) && <p>{upcoming ? `Clock in opens two hours before your next shift: ${new Intl.DateTimeFormat("en-US", { timeZone: upcoming.timezone, weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date(upcoming.startsAt))} at ${upcoming.locationName}.` : "You have no published shift to clock in to right now."}</p>}
      {target && now < Date.parse(target.startsAt) && <p>You can clock in early. Pay counts from {clockTime(target.startsAt, target.timezone)}; ask for the early minutes when you clock out.</p>}
      {editing && (target || runningCoverage) ? startForm : <div className="clock-panel__actions">
        {(target || runningCoverage) && <button type="button" className="clock-panel__main" disabled={busy} onClick={() => void controls.clockIn(source())}>Clock in</button>}
      </div>}
      {!editing && (target || runningCoverage) && <div className="clock-panel__links"><button type="button" className="text-link" onClick={openStart}>I started earlier</button></div>}
    </>}
    {extras.length > 0 && <ExtraTimeAsk extras={extras} controls={controls} locationId={clock?.location_id ?? ""} onDone={() => setExtras([])} />}
    {error && <p className="clock-panel__error" role="alert">{error}</p>}
  </section>;
}
