"use client";

import { KeptNotice, useKeptForm, usePendingFinalization, finalizationUnconfirmed } from "../form-session";
import type { HoursDay, HoursLocation, HoursPerson, HoursRecordRef, HoursRequest, HoursWeek } from "@bm/database";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ModalDialog } from "../modal-dialog";
import { apiGet, apiSend, idempotencyKey, intentAt } from "../module-client-utils";
import { useToast } from "../toast";
import { clockTime, duration } from "./clock-panel";
import { DayList, dayLabel } from "./hours-days";
import { mondayOf } from "./use-work-clock";
import { zonedInstant } from "../cash/cash-format";
import { personChoices, personLabels } from '../people-picker';
import { csvText } from "../../lib/csv-text";

const shiftWeek = (week: string, days: number) => { const date = new Date(`${week}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + days); return date.toISOString().slice(0, 10); };
const pastStatuses = new Set(["recorded", "missing", "extra"]);
/** Paid minus planned, over the shifts that are over (a shift still running or still to come is left out). */
export function difference(person: HoursPerson): number {
  return person.days.filter((day) => pastStatuses.has(day.status)).reduce((total, day) => total + Number(day.paid_seconds) - Number(day.planned_seconds), 0);
}
function differenceText(seconds: number): string {
  if (Math.abs(seconds) < 60) return "On time";
  return `${seconds < 0 ? "−" : "+"}${duration(Math.abs(seconds))}`;
}
export function needsAttention(person: HoursPerson): boolean {
  return person.late_count > 0 || person.missing_count > 0 || person.request_count > 0 || person.still_clocked_in || person.days.some((day) => day.status === "not_clocked_in");
}
function Attention({ person }: { readonly person: HoursPerson }) {
  const items: { text: string; tone: string }[] = [];
  if (person.still_clocked_in) items.push({ text: "Still clocked in", tone: "warn" });
  if (person.days.some((day) => day.status === "not_clocked_in")) items.push({ text: "Not clocked in", tone: "warn" });
  if (person.missing_count > 0) items.push({ text: person.missing_count === 1 ? "1 shift with no time" : `${person.missing_count} shifts with no time`, tone: "danger" });
  if (person.late_count > 0) items.push({ text: person.late_count === 1 ? "Late 1×" : `Late ${person.late_count}×`, tone: "warn" });
  if (person.request_count > 0) items.push({ text: person.request_count === 1 ? "1 extra-time request" : `${person.request_count} extra-time requests`, tone: "quiet" });
  if (items.length === 0) return <span className="field-note">—</span>;
  return <span className="hours-badges">{items.map((item) => <span key={item.text} className={`hours-badge hours-badge--${item.tone}`}>{item.text}</span>)}</span>;
}

function csv(people: readonly HoursPerson[], week: string): string {
  const quote = csvText;
  const hours = (seconds: number) => (seconds / 3600).toFixed(2);
  const lines = [["Week starting", "Person", "Location", "Planned hours", "Recorded hours", "Paid hours", "Difference hours", "Late", "Shifts with no time", "Extra-time requests"].join(",")];
  for (const person of people) lines.push([week, quote(person.name), quote(person.location_name), hours(Number(person.planned_seconds)), hours(Number(person.worked_seconds)),
    hours(Number(person.paid_seconds)), hours(difference(person)), String(person.late_count), String(person.missing_count), String(person.request_count)].join(","));
  return lines.join("\n");
}

function RequestRow({ ask, person, onDecided }: { readonly ask: HoursRequest; readonly person: HoursPerson; readonly onDecided: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const decide = async (decision: "approve" | "reject") => {
    setBusy(true); setProblem(null);
    try {
      await apiSend(`/api/v1/unscheduled-work/${ask.id}/decision`, "POST", { expected_version: ask.version, decision, notes: "" }, idempotencyKey("hours-decision"), undefined, undefined, intentAt('hours.unscheduled', person.location_id));
      toast.success(decision === "approve" ? `Approved ${duration(ask.seconds)} for ${person.name}.` : "Declined.");
      onDecided();
    } catch (error) { setProblem(error instanceof Error ? error.message : "That did not work."); }
    finally { setBusy(false); }
  };
  return <li className="hours-ask">
    <div><strong>{person.name}</strong> · {person.location_name}</div>
    <div className="field-note">{dayLabel(ask.starts_at, person.timezone)} {clockTime(ask.starts_at, person.timezone)} – {clockTime(ask.ends_at, person.timezone)} · {duration(ask.seconds)} · “{ask.reason}”</div>
    <div className="module-toolbar"><button type="button" className="module-button" disabled={busy} onClick={() => void decide("approve")}>Approve {duration(ask.seconds)}</button>
      <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void decide("reject")}>Decline</button></div>
    {problem && <p role="alert" className="module-message module-message--error">{problem}</p>}
  </li>;
}

function SettingsForm({ locations, initial, onClose, onSaved }: { readonly locations: readonly HoursLocation[]; readonly initial: string; readonly onClose: () => void; readonly onSaved: () => void }) {
  const toast = useToast();
  const editable = locations.filter((item) => item.can_change_settings);
  const [chosen, setChosen] = useState(editable.some((item) => item.id === initial) ? initial : editable[0]?.id ?? "");
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const current = editable.find((item) => item.id === chosen);
  // FX-06: unsent minutes are kept per location in this app session: closing the dialog keeps them (reopening brings them
  // back, with a Discard choice) and leaving the page asks first.
  const formRef = useRef<HTMLFormElement>(null);
  const kept = useKeptForm(formRef, { kind: "hours.settings", path: `/api/v1/locations/${chosen}`, label: "Hours settings" });
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (current === undefined) return;
    const form = new FormData(event.currentTarget), number = (name: string) => Number(form.get(name));
    setBusy(true); setProblem(null);
    try {
      await apiSend(`/api/v1/locations/${current.id}/hours-settings`, "POST", { on_time_minutes: number("on_time"), clock_in_reminder_minutes: number("in"),
        clock_out_reminder_minutes: number("out"), expected_version: current.version }, idempotencyKey("hours-settings"));
      toast.success(`Hours settings saved for ${current.name}.`);
      kept.saved();
      onSaved();
    } catch (error) { setProblem(error instanceof Error ? error.message : "The settings were not saved."); }
    finally { setBusy(false); }
  };
  return <ModalDialog title="Hours settings" sub="On-time minutes and clock reminders, per location." onClose={onClose}>
    {current === undefined ? <p>You can&apos;t change Hours settings at these locations.</p> : <form ref={formRef} key={current.id} className="module-stack" onSubmit={(event) => void save(event)}>
      <KeptNotice session={kept.session} />
      {editable.length > 1 && <label className="form-field"><span>Location</span><select value={chosen} onChange={(event) => setChosen(event.target.value)}>{editable.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
      <label className="form-field"><span>Counts as on time within (minutes)</span><input name="on_time" type="number" inputMode="numeric" min={0} max={60} required defaultValue={current.on_time_minutes} /></label>
      <p className="field-note">A change applies to pay from today on; days already worked keep the minutes they had.</p>
      <p className="field-note">Within these minutes of the shift start or end, pay uses the scheduled time. A late clock-in is still marked, however small.</p>
      <label className="form-field"><span>Clock-in reminder (minutes before the shift)</span><input name="in" type="number" inputMode="numeric" min={0} max={120} required defaultValue={current.clock_in_reminder_minutes} /></label>
      <label className="form-field"><span>Clock-out reminder (minutes before the shift ends)</span><input name="out" type="number" inputMode="numeric" min={0} max={120} required defaultValue={current.clock_out_reminder_minutes} /></label>
      {problem && <p role="alert" className="module-message module-message--error">{problem}</p>}
      <div className="fuel-ledger__actions"><button type="submit" className="module-button" disabled={busy}>Save settings</button></div>
    </form>}
  </ModalDialog>;
}

export interface TeamHoursProps {
  readonly initialLocationId: string;
  readonly initialWeek?: string;
  /** "Add a record" (the manager time entry form), when the person may add one. */
  readonly addRecord?: ReactNode;
  /** Opens a saved time record for correcting. */
  readonly onFix?: (locationId: string, record: HoursRecordRef, day: HoursDay) => void;
}

/** Hours for owners and managers: the team week at all their locations, planned vs recorded vs paid. */
export function TeamHours({ initialLocationId, initialWeek, addRecord, onFix }: TeamHoursProps) {
  const [week, setWeek] = useState(() => initialWeek && /^\d{4}-\d{2}-\d{2}$/u.test(initialWeek) ? mondayOf(Date.parse(`${initialWeek}T12:00:00`)) : mondayOf(Date.now()));
  const [data, setData] = useState<HoursWeek | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [thisWeek] = useState(() => mondayOf(Date.now()));
  const [location, setLocation] = useState(initialLocationId);
  const [person, setPerson] = useState("");
  const [show, setShow] = useState<"all" | "attention">("all");
  const [open, setOpen] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"review" | "settings" | "add" | null>(null);
  const [forcing, setForcing] = useState<HoursPerson | null>(null);
  const [reload, setReload] = useState(0);
  const refresh = useCallback(() => setReload((value) => value + 1), []);
  useEffect(() => {
    let live = true;
    apiGet<HoursWeek>(`/api/v1/hours/team?week=${week}`).then((value) => { if (live) { setData(value); setError(null); } })
      .catch((problem: unknown) => { if (live) setError(problem instanceof Error ? problem.message : "Team hours could not be loaded."); });
    return () => { live = false; };
  }, [week, reload]);

  const locations = useMemo(() => data?.locations ?? [], [data]);
  const scoped = useMemo(() => (data?.people ?? []).filter((item) => location === "" || !locations.some((place) => place.id === location) || item.location_id === location), [data, location, locations]);
  // FIN-06: people are chosen by id; two people with the same name are two choices.
  const labels = useMemo(() => personLabels(data?.people ?? []), [data]);
  const names = useMemo(() => { const inScope = new Set(scoped.map((item) => item.person_id)); return personChoices(data?.people ?? []).filter((item) => inScope.has(item.id)); }, [data, scoped]);
  const rows = scoped.filter((item) => (person === "" || item.person_id === person) && (show === "all" || needsAttention(item)));
  const sum = (pick: (item: HoursPerson) => number) => rows.reduce((total, item) => total + pick(item), 0);
  const clocked = scoped.filter((item) => item.clock !== null);
  const asks = scoped.flatMap((item) => item.requests.map((ask) => ({ ask, person: item })));
  const detail = rows.find((item) => item.employee_location_id === open) ?? scoped.find((item) => item.employee_location_id === open) ?? null;
  const canSettings = locations.some((item) => item.can_change_settings);
  const end = shiftWeek(week, 6);
  const download = () => {
    const blob = new Blob([csv(rows, week)], { type: "text/csv" }), link = document.createElement("a");
    link.href = URL.createObjectURL(blob); link.download = `team-hours-${week}.csv`; link.click(); URL.revokeObjectURL(link.href);
  };

  return <section className="team-hours module-stack" aria-labelledby="team-hours-h">
    <div className="pnc-days__head">
      <div><h1 id="team-hours-h">Hours</h1><p className="field-note">Who worked, against the published schedule. Your own hours are under My hours.</p></div>
      <div className="team-hours__actions">
        {canSettings && <button type="button" className="module-button module-button--secondary" onClick={() => setDialog("settings")}>Settings</button>}
        <button type="button" className="module-button module-button--secondary" onClick={() => setDialog("review")}>Review requests{asks.length > 0 && <span className="hours-count">{asks.length}</span>}</button>
        {addRecord && <button type="button" className="module-button" onClick={() => setDialog("add")}>+ Add a record</button>}
      </div>
    </div>
    <div className="vendors-filters hours-filters">
      <label className="form-field"><span>Location</span><select value={locations.some((item) => item.id === location) ? location : ""} onChange={(event) => { setLocation(event.target.value); setPerson(""); }}>
        <option value="">All my locations</option>{locations.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <div className="form-field hours-week"><span>Week</span><div className="hours-week-nav">
        <button type="button" className="module-button module-button--secondary" aria-label="Previous week" onClick={() => setWeek(shiftWeek(week, -7))}>‹</button>
        <span>{dayLabel(`${week}T12:00:00Z`, "UTC")} – {dayLabel(`${end}T12:00:00Z`, "UTC")}</span>
        <button type="button" className="module-button module-button--secondary" aria-label="Next week" onClick={() => setWeek(shiftWeek(week, 7))}>›</button>
        {week !== thisWeek && <button type="button" className="text-link" onClick={() => setWeek(thisWeek)}>This week</button>}
      </div></div>
      <label className="form-field"><span>Employee</span><select value={person} onChange={(event) => setPerson(event.target.value)}><option value="">Everyone</option>{names.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      <label className="form-field"><span>Show</span><select value={show} onChange={(event) => setShow(event.target.value as "all" | "attention")}><option value="all">Everyone</option><option value="attention">Needs attention</option></select></label>
    </div>
    {error && <p role="alert" className="module-message module-message--error">{error}</p>}
    {data === null && error === null && <p role="status">Loading team hours…</p>}
    {clocked.length > 0 && <section className="hours-now" aria-labelledby="hours-now-h"><h2 id="hours-now-h">Clocked in now</h2>
      <div className="hours-now__list">{clocked.map((item) => item.clock && <span key={item.employee_location_id} className={`hours-now__chip${item.clock.overdue ? " hours-now__chip--late" : ""}`}>
        <strong>{item.name}</strong> · {item.location_name} · {item.clock.overdue ? `still clocked in — shift ended ${clockTime(item.clock.shift_ends_at, item.timezone)}`
          : item.clock.on_break ? "on break" : `since ${clockTime(item.clock.started_at, item.timezone)}`}
        {item.clock.id && <> · <button type="button" className="text-link" onClick={() => setForcing(item)}>Force clock out</button></>}</span>)}</div></section>}
    {data && <div className="pnc-stats" aria-label="Week totals">
      <div><span>Planned</span><strong>{duration(sum((item) => Number(item.planned_seconds)))}</strong></div>
      <div><span>Recorded</span><strong>{duration(sum((item) => Number(item.worked_seconds)))}</strong></div>
      <div><span>Paid time</span><strong>{duration(sum((item) => Number(item.paid_seconds)))}</strong></div>
      <div><span>Late arrivals</span><strong>{sum((item) => item.late_count)}</strong></div>
      <div><span>To review</span><strong>{sum((item) => item.request_count)}</strong></div>
    </div>}
    {data && (rows.length === 0 ? <p className="field-note">{scoped.length === 0 ? "No shifts or time this week." : "Nobody matches these filters."}</p> : <div className="pnc-table-wrap">
      <table className="pnc-table hours-table">
        <caption className="visually-hidden">Team hours, week of {week}</caption>
        <thead><tr><th scope="col">Person</th><th scope="col">Location</th><th scope="col" className="pnc-num">Planned</th><th scope="col" className="pnc-num">Recorded</th>
          <th scope="col" className="pnc-num">Paid</th><th scope="col" className="pnc-num">Difference</th><th scope="col">Attention</th></tr></thead>
        <tbody>{rows.map((item) => { const diff = difference(item); return <tr key={item.employee_location_id}>
          <th scope="row"><button type="button" className="pnc-row__open" onClick={() => setOpen(item.employee_location_id)} aria-label={`${labels.get(item.person_id) ?? item.name} at ${item.location_name}: days`}>{labels.get(item.person_id) ?? item.name}</button>
            <small className="hours-row__phone">{duration(item.planned_seconds)} planned · {duration(item.paid_seconds)} paid</small></th>
          <td data-label="Location">{item.location_name}</td>
          <td data-label="Planned" className="pnc-num">{duration(item.planned_seconds)}</td>
          <td data-label="Recorded" className="pnc-num">{duration(item.worked_seconds)}</td>
          <td data-label="Paid" className="pnc-num"><strong>{duration(item.paid_seconds)}</strong></td>
          <td data-label="Difference" className={`pnc-num${Math.abs(diff) < 60 ? " hours-ok" : diff < 0 ? " hours-short" : ""}`}>{differenceText(diff)}</td>
          <td data-label="Attention"><Attention person={item} /></td>
        </tr>; })}</tbody>
        <tfoot><tr><th scope="row" colSpan={2}>Total · {rows.length} {rows.length === 1 ? "person" : "people"}</th>
          <td className="pnc-num">{duration(sum((item) => Number(item.planned_seconds)))}</td><td className="pnc-num">{duration(sum((item) => Number(item.worked_seconds)))}</td>
          <td className="pnc-num">{duration(sum((item) => Number(item.paid_seconds)))}</td><td className="pnc-num">{differenceText(sum(difference))}</td><td /></tr></tfoot>
      </table>
    </div>)}
    {data && <p className="field-note">“On time” means within each location&apos;s on-time minutes ({locations.map((item) => `${item.name}: ${item.on_time_minutes} min`).join(", ")}). Paid time uses the scheduled time there; a late clock-in is still marked.
      {" "}<button type="button" className="text-link pnc-days__csv" onClick={download}>Download CSV</button></p>}

    {detail !== null && <ModalDialog title={detail.name} sub={`${dayLabel(`${week}T12:00:00Z`, "UTC")} – ${dayLabel(`${end}T12:00:00Z`, "UTC")} · ${detail.location_name}`} onClose={() => setOpen(null)}>
      <div className="pnc-trio hours-trio"><div><span>Planned</span><strong>{duration(detail.planned_seconds)}</strong></div><div><span>Recorded</span><strong>{duration(detail.worked_seconds)}</strong></div>
        <div><span>Paid time</span><strong>{duration(detail.paid_seconds)}</strong></div></div>
      <p className="field-note">Paid time uses the scheduled time when a day is within {detail.on_time_minutes} minutes.</p>
      <DayList person={detail} {...(onFix ? { onFix: (day: HoursDay) => { const record = day.records[0]; if (record) { setOpen(null); onFix(detail.location_id, record, day); } } } : {})} />
      {detail.requests.length > 0 && <section className="pnc-section" aria-label="Extra-time requests"><h3>Extra-time requests</h3>
        <ul className="hours-asks">{detail.requests.map((ask) => <RequestRow key={ask.id} ask={ask} person={detail} onDecided={refresh} />)}</ul></section>}
    </ModalDialog>}
    {forcing !== null && forcing.clock !== null && <ForceClockOut person={forcing} onClose={() => setForcing(null)} onDone={() => { setForcing(null); refresh(); }} />}
    {dialog === "review" && <ModalDialog title="Extra-time requests" sub={asks.length === 0 ? "Nothing is waiting." : `${asks.length} waiting this week.`} onClose={() => setDialog(null)}>
      {asks.length === 0 ? <p>No extra-time requests are waiting for this week.</p> : <ul className="hours-asks">{asks.map(({ ask, person: who }) => <RequestRow key={ask.id} ask={ask} person={who} onDecided={refresh} />)}</ul>}
    </ModalDialog>}
    {dialog === "settings" && <SettingsForm locations={locations} initial={location} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); refresh(); }} />}
    {dialog === "add" && addRecord && <ModalDialog title="Add a record" sub="Time for someone who could not clock in." onClose={() => { setDialog(null); refresh(); }} wide>{addRecord}</ModalDialog>}
  </section>;
}

/** "YYYY-MM-DDTHH:MM" wall time of an instant in a time zone, for a datetime-local field. */
function localInput(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

/** A manager or owner closes someone's clock (owner, 16 Nov 2026): the end is between the clock-in and the end of the shift. */
function ForceClockOut({ person, onClose, onDone }: { readonly person: HoursPerson; readonly onClose: () => void; readonly onDone: () => void }) {
  const toast = useToast();
  const clock = person.clock;
  const tz = person.timezone;
  const [end, setEnd] = useState(() => localInput(clock?.shift_ends_at ?? new Date().toISOString(), tz)), [reason, setReason] = useState("Forgot to clock out");
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  // FX-06: the typed end time and reason are kept when leaving with the dialog open; Cancel discards them.
  const formRef = useRef<HTMLFormElement>(null);
  const kept = useKeptForm(formRef, { kind: "hours.clock-out", path: `/api/v1/locations/${person.location_id}`, record: clock?.id ?? "none", label: `Clock out ${person.name}` });
  const finalization = usePendingFinalization("hours.clock-out", person.location_id, clock?.id ?? "none");
  const blocked = busy || finalization.pending;
  if (clock === null || !clock.id) return null;
  const clockId = clock.id;
  const min = localInput(clock.started_at, tz), max = localInput(clock.shift_ends_at, tz);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const instant = zonedInstant(end, tz);
    if (instant === null || end <= min || end > max) { setProblem("Pick a time after the clock-in and no later than the end of the shift."); return; }
    const pendingToken = finalization.begin(); if (pendingToken === null) return;
    setBusy(true); setProblem(null);
    try {
      await apiSend(`/api/v1/locations/${person.location_id}/clocked-in/${clockId}/force`, "POST", { end_at: instant, reason: reason.trim() || null }, idempotencyKey("clock-force"), undefined, undefined, intentAt('hours.clock-out', person.location_id));
      kept.saved(); toast.success(`${person.name} was clocked out.`); onDone();
    } catch (error) { finalization.fail(pendingToken); setProblem(error instanceof Error ? error.message : "The clock could not be closed."); }
    finally { finalization.end(pendingToken); setBusy(false); }
  }
  return <ModalDialog title={`Force clock out · ${person.name}`} sub={`Clocked in ${clockTime(clock.started_at, tz)} · shift ends ${clockTime(clock.shift_ends_at, tz)}`} onClose={onClose}>
    <form ref={formRef} className="module-form" onSubmit={(event) => void submit(event)}>
      <KeptNotice session={kept.session} discardable={false} />
      <label className="form-field">End time<input name="end_at" readOnly={blocked} type="datetime-local" required value={end} min={min} max={max} onChange={(event) => setEnd(event.target.value)} /></label>
      <p className="field-note">Choose a time after the clock-in and no later than the end of the shift. The end of the shift is filled in for you. If {person.name} stayed longer, they can ask for the extra time and you approve it.</p>
      <label className="form-field">Reason (optional)<input name="reason" readOnly={blocked} maxLength={400} value={reason} onChange={(event) => setReason(event.target.value)} /></label>
      {finalization.failed && !problem && <p role="alert" className="module-message module-message--error">{finalizationUnconfirmed}</p>}
      {problem && <p role="alert" className="module-message module-message--error">{problem}</p>}
      <div className="module-toolbar"><button type="submit" className="module-button" disabled={blocked}>Clock out</button>
        <button type="button" className="module-button module-button--secondary" disabled={blocked} onClick={() => { kept.cancel(); onClose(); }}>Cancel</button></div>
    </form>
  </ModalDialog>;
}
