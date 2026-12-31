"use client";

import { KeptNotice, useKeptForm, usePendingFinalization, finalizationUnconfirmed } from "../form-session";
import type { ClockHistory, HoursDay, HoursLocation, HoursPerson, HoursRecordRef, HoursRequest, HoursRequestItem, HoursRequests, HoursWeek } from "@bm/database";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ModalDialog } from "../modal-dialog";
import { apiGet, apiSend, idempotencyKey, intentAt } from "../module-client-utils";
import { useToast } from "../toast";
import { clockTime, duration } from "./clock-panel";
import { DayBadges, DayList, dayLabel, dayViews, earlyLeaveMinutes, lateMinutes, type DayView } from "./hours-days";
import { AskActions, ChangeClockTimes, ClockChanges, ClockSteps, RequestCard, Timeline, askLine, askSummary, firstName, initials, rangeText, type Span } from "./hours-parts";
import { AutoAsks, AutoDayForm, sendAutoDay, StoreAutoClock } from "../virtual/auto-clock";
import "../hours-pay.css";
import { mondayOf } from "./use-work-clock";
import { zonedInstant } from "../cash/cash-format";
import { personLabels } from '../people-picker';
import { csvText } from "../../lib/csv-text";

const shiftWeek = (week: string, days: number) => { const date = new Date(`${week}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + days); return date.toISOString().slice(0, 10); };
const pastStatuses = new Set(["recorded", "missing", "extra"]);
/** Paid minus planned, over the shifts that are over (a shift still running or still to come is left out). */
export function difference(person: HoursPerson): number {
  return person.days.filter((day) => pastStatuses.has(day.status)).reduce((total, day) => total + Number(day.paid_seconds) - Number(day.planned_seconds), 0);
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
  const recorded = dayViews(person).flatMap((view) => [...(view.clock ? [view.clock] : []), ...view.approved.map((item) => item.span)]);
  const summary = askSummary(ask, recorded);
  return <li className="hours-ask">
    <div><strong>{person.name}</strong> · {person.location_name}</div>
    <div className="field-note">{dayLabel(ask.starts_at, person.timezone)} {clockTime(ask.starts_at, person.timezone)} – {clockTime(ask.ends_at, person.timezone)} · {askLine(summary)} · “{ask.reason}”</div>
    <AskActions ask={{ ...ask, location_id: person.location_id }} summary={summary} who={person.name} onDone={(text) => { toast.success(text); onDecided(); }} />
  </li>;
}

function ClockRules({ locations, initial, onSaved }: { readonly locations: readonly HoursLocation[]; readonly initial: string; readonly onSaved: () => void }) {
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
  return <section className="hp-card" aria-label="Clock rules"><h2>Clock rules{current ? ` at ${current.name}` : ""}</h2>
    {current === undefined ? <p>You can&apos;t change Hours settings at these locations.</p> : <form ref={formRef} key={current.id} className="module-stack" onSubmit={(event) => void save(event)}>
      <KeptNotice session={kept.session} />
      {editable.length > 1 && <label className="form-field"><span>Location</span><select value={chosen} onChange={(event) => setChosen(event.target.value)}>{editable.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
      <label className="form-field"><span>Counts as on time within (minutes)</span><input name="on_time" type="number" inputMode="numeric" min={0} max={60} required defaultValue={current.on_time_minutes} /></label>
      <p className="field-note">A change applies to pay from today on; days already worked keep the minutes they had.</p>
      <p className="field-note">Within these minutes of the shift start or end, pay uses the scheduled time. A late clock-in is still marked, however small.</p>
      <label className="form-field"><span>Clock-in reminder (minutes before the shift)</span><input name="in" type="number" inputMode="numeric" min={0} max={120} required defaultValue={current.clock_in_reminder_minutes} /></label>
      <label className="form-field"><span>Clock-out reminder (minutes before the shift ends)</span><input name="out" type="number" inputMode="numeric" min={0} max={120} required defaultValue={current.clock_out_reminder_minutes} /></label>
      {problem && <p role="alert" className="module-message module-message--error">{problem}</p>}
      <div><button type="submit" className="hp-button" disabled={busy}>Save rules</button></div>
    </form>}
  </section>;
}

export interface TeamHoursProps {
  readonly initialLocationId: string;
  readonly initialWeek?: string;
  /** "Add a record" (the manager time entry form), when the person may add one. */
  readonly addRecord?: ReactNode;
  /** Opens a saved time record in the full record view (breaks and history). */
  readonly onFix?: (locationId: string, record: HoursRecordRef, day: HoursDay) => void;
  /** Opens Work locations, to add someone or change where they work. */
  readonly onPeople?: () => void;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
/** The calendar date of an instant in a time zone. */
const dateIn = (value: string, timeZone: string) => { try { return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value)); } catch { return value.slice(0, 10); } };
const anchorOf = (day: HoursDay) => day.planned_start ?? day.recorded_start ?? day.clock_started_at;
interface Cell { readonly tone: "ok" | "warn" | "bad" | "wait" | "now" | "plan" | "off"; readonly text: string; readonly views: readonly DayView[]; readonly waiting: readonly HoursRequest[] }

/** One person's seven days, each a cell like the canvas: hours, late, no time, asked, planned, now. */
function weekCells(person: HoursPerson, week: string): Cell[] {
  const views = dayViews(person), shown = new Set(views.flatMap((view) => view.waiting.map((item) => item.id)));
  return WEEKDAYS.map((_, index) => {
    const date = shiftWeek(week, index);
    const mine = views.filter((view) => { const at = anchorOf(view.day); return at !== null && dateIn(at, person.timezone) === date; });
    const loose = person.requests.filter((ask) => !shown.has(ask.id) && dateIn(ask.starts_at, person.timezone) === date);
    const waiting = [...mine.flatMap((view) => view.waiting.map((item) => person.requests.find((ask) => ask.id === item.id)).filter((ask): ask is HoursRequest => ask !== undefined)), ...loose];
    if (mine.length === 0 && loose.length === 0) return { tone: "off", text: "–", views: [], waiting: [] };
    const statuses = mine.map((view) => view.day.status);
    const total = mine.reduce((sum, view) => sum + (view.day.recorded_start || view.approved.length > 0 ? view.totalSeconds ?? 0 : 0), 0);
    const asked = waiting.reduce((sum, ask) => sum + Number(ask.seconds), 0);
    if (statuses.some((status) => status === "on_shift" || status === "still_clocked_in")) return { tone: "now", text: "Now", views: mine, waiting };
    if (statuses.includes("absent") && total === 0) return { tone: "bad", text: "0h", views: mine, waiting };
    if (statuses.some((status) => status === "missing" || status === "not_clocked_in") && total === 0) return { tone: "bad", text: statuses.includes("missing") ? "No time" : "Not in", views: mine, waiting };
    if (waiting.length > 0) return { tone: "wait", text: total > 0 ? `${duration(total)} +${duration(asked)}` : `+${duration(asked)}`, views: mine, waiting };
    if (statuses.every((status) => status === "planned")) {
      const first = mine[0]?.day;
      return { tone: "plan", text: first?.planned_start ? clockTime(first.planned_start, person.timezone).replace(":00", "").replace(" ", "").toLowerCase() : "Planned", views: mine, waiting };
    }
    const off = mine.some((view) => lateMinutes(view.day) >= 1 || earlyLeaveMinutes(view.day) > person.on_time_minutes || Number(view.day.paid_seconds) + 60 < Number(view.day.planned_seconds) && view.day.status === "recorded");
    return { tone: off ? "warn" : "ok", text: duration(total), views: mine, waiting };
  });
}

/** Day panel: timeline, what counts, the request with only its new part, change clock times. */
function DayPanel({ person, date, cell, onClose, onChanged, onFix }: { readonly person: HoursPerson; readonly date: string; readonly cell: Cell; readonly onClose: () => void; readonly onChanged: () => void; readonly onFix?: TeamHoursProps["onFix"] }) {
  const toast = useToast();
  const tz = person.timezone;
  const span = (a: string | null, b: string | null): Span[] => a && b && Date.parse(b) > Date.parse(a) ? [[Date.parse(a), Date.parse(b)]] : [];
  const plan = cell.views.flatMap((view) => span(view.day.planned_start, view.day.planned_end));
  const clocked = [...cell.views.flatMap((view) => view.clock ? [view.clock] : []), ...cell.views.flatMap((view) => view.approved.map((item) => item.span))];
  // A day counted from the schedule was never clocked.
  const counted = cell.views.length > 0 && cell.views.every((view) => view.day.auto), clockedLabel = counted ? "Counted" : "Clocked";
  const asked = cell.waiting.map((ask) => [Date.parse(ask.starts_at), Date.parse(ask.ends_at)] as Span);
  const paid = cell.views.reduce((sum, view) => sum + (view.day.recorded_start || view.approved.length > 0 ? view.totalSeconds ?? 0 : 0), 0);
  const done = (text: string) => { toast.success(text); onChanged(); };
  const [history, setHistory] = useState<ClockHistory | null>(null), [historyError, setHistoryError] = useState(false);
  useEffect(() => {
    let live = true;
    apiGet<ClockHistory>(`/api/v1/hours/clock-history?from=${date}&through=${date}&location=${person.location_id}`)
      .then((value) => { if (live) { setHistory(value); setHistoryError(false); } }).catch(() => { if (live) setHistoryError(true); });
    return () => { live = false; };
  }, [date, person.location_id]);
  const records = cell.views.flatMap((view) => view.day.records.map((record) => ({ record, day: view.day })));
  return <ModalDialog panel title={`${person.name} · ${dayLabel(`${date}T12:00:00Z`, "UTC")}`} sub={person.location_name} onClose={onClose}>
    <Timeline timeZone={tz} rows={[{ label: "Scheduled", kind: "plan", spans: plan }, { label: clockedLabel, kind: "clock", spans: clocked }, { label: "Asked to add", kind: "ask", spans: asked }]} />
    <div className="hp-facts">
      {cell.views.map((view) => <div key={view.index} className="hp-fact"><span>{view.day.kind === "extra" ? "Extra time" : "Scheduled"}<br /><small>{view.day.planned_start ? rangeText(view.day.planned_start, view.day.planned_end ?? view.day.planned_start, tz) : "No shift"}</small></span>
        <DayBadges day={view.day} onTime={person.on_time_minutes} /></div>)}
      <div className="hp-fact"><span>{clockedLabel}</span><strong>{clocked.length === 0 ? "No time" : clocked.map(([s, e]) => rangeText(s, e, tz)).join(", ")}</strong></div>
      {asked.length > 0 && <div className="hp-fact"><span>Asked to add</span><strong>{asked.map(([s, e]) => rangeText(s, e, tz)).join(", ")}</strong></div>}
      <div className="hp-fact"><span>Paid now</span><strong>{duration(paid)}</strong></div>
    </div>
    {cell.waiting.map((ask) => { const summary = askSummary(ask, clocked); const one = summary.parts.length === 1 ? summary.parts[0] : undefined;
      return <div key={ask.id} className="hp-ask" aria-label="Extra-time request">
        <strong>{person.name} asked to add {rangeText(ask.starts_at, ask.ends_at, tz)} ({duration(ask.seconds)})</strong>
        <span>{summary.clockedSeconds >= 60 && one ? `${duration(summary.clockedSeconds)} is already clocked, so only ${rangeText(one[0], one[1], tz)} (${duration(summary.newSeconds)}) is new.` : askLine(summary)}</span>
        <span>“{ask.reason}”</span>
        <AskActions ask={{ ...ask, location_id: person.location_id }} summary={summary} who={person.name} onDone={done} />
      </div>; })}
    {historyError ? <p className="hp-muted" role="status">The clock history could not be loaded.</p> : history && <ClockSteps clocks={history.clocks.filter((clock) => clock.person_id === person.person_id)} />}
    {cell.views.filter((view) => view.day.auto && view.day.kind === "shift" && view.day.shift_id !== null && view.day.status !== "planned" && !view.day.clock_started_at).map((view) => <section key={`auto-${view.day.shift_id}`} className="hp-card"><h3>Counted from the schedule</h3>
      <AutoDayForm day={view.day} timeZone={tz} ask={false} send={sendAutoDay(person.location_id, view.day.shift_id ?? "")} onDone={(text) => { done(text); onClose(); }} /></section>)}
    {records.map(({ record, day }) => <div key={record.id} className="module-stack">
      {!day.auto && <ChangeClockTimes locationId={person.location_id} record={record} timeZone={tz} onSaved={done} />}
      {onFix && <button type="button" className="hp-link" onClick={() => { onClose(); onFix(person.location_id, record, day); }}>Breaks and history</button>}
    </div>)}
  </ModalDialog>;
}

/** Hours › Requests: what is waiting with only the new part to approve, and what was decided. */
function RequestsView({ week, location, onChanged, onOpenDay }: { readonly week: string; readonly location: string; readonly onChanged: () => void; readonly onOpenDay: (item: HoursRequestItem) => void }) {
  const toast = useToast();
  const [data, setData] = useState<HoursRequests | null>(null), [error, setError] = useState<string | null>(null), [reload, setReload] = useState(0);
  const [history, setHistory] = useState<ClockHistory | null>(null), [historyError, setHistoryError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    apiGet<ClockHistory>(`/api/v1/hours/clock-history?from=${shiftWeek(week, -28)}&through=${shiftWeek(week, 6)}${location ? `&location=${location}` : ""}`)
      .then((value) => { if (live) { setHistory(value); setHistoryError(null); } })
      .catch((problem: unknown) => { if (live) setHistoryError(problem instanceof Error ? problem.message : "Clock changes could not be loaded."); });
    return () => { live = false; };
  }, [week, location, reload]);
  useEffect(() => {
    let live = true;
    apiGet<HoursRequests>(`/api/v1/hours/requests?since=${shiftWeek(week, -28)}${location ? `&location=${location}` : ""}`).then((value) => { if (live) { setData(value); setError(null); } })
      .catch((problem: unknown) => { if (live) setError(problem instanceof Error ? problem.message : "Requests could not be loaded."); });
    return () => { live = false; };
  }, [week, location, reload]);
  const waiting = (data?.requests ?? []).filter((item) => item.state === "pending"), decided = (data?.requests ?? []).filter((item) => item.state !== "pending");
  const done = (text: string) => { toast.success(text); setReload((value) => value + 1); onChanged(); };
  return <div className="hp-grid-2 hp-requests">
    <section className="hp-col" aria-label="Waiting for you"><h2>Waiting for you · {waiting.length}</h2>
      {error && <p role="alert" className="module-message module-message--error">{error}</p>}
      {data === null && error === null && <p role="status">Loading requests…</p>}
      {data && waiting.length === 0 && <p className="field-note">Nothing is waiting.</p>}
      {waiting.map((item) => <RequestCard key={item.id} item={item} onDone={done} onOpenDay={onOpenDay} />)}
    </section>
    <section className="hp-col" aria-label="Decided"><h2>Decided</h2>
      {data && decided.length === 0 ? <p className="field-note">Nothing decided in the last four weeks.</p> : <div className="hp-table-wrap"><table className="hp-table">
        <thead><tr><th scope="col">Person</th><th scope="col">Day and time asked</th><th scope="col" className="hp-num">Hours</th><th scope="col">Decision</th><th scope="col">By, when</th></tr></thead>
        <tbody>{decided.map((item) => <tr key={item.id}><th scope="row">{item.name}<br /><span className="hp-muted">{item.location_name}</span></th>
          <td>{dayLabel(item.starts_at, item.timezone)} · {rangeText(item.starts_at, item.ends_at, item.timezone)}</td><td className="hp-num">{duration(item.seconds)}</td>
          <td><span className={`hp-chip ${item.state === "approved" ? "hp-chip--ok" : "hp-chip--bad"}`}>{item.state === "approved" ? "Approved" : "Declined"}</span></td>
          <td>{item.reviewed_by_me ? "You" : item.reviewed_by_name ?? "—"}{item.reviewed_at ? `, ${dayLabel(item.reviewed_at, item.timezone)}` : ""}</td></tr>)}</tbody>
      </table></div>}
      {historyError ? <p role="alert" className="module-message module-message--error">{historyError}</p> : history && <ClockChanges clocks={history.clocks} />}
    </section>
  </div>;
}

/** Hours for owners and managers (redesigned 19 Dec 2026): Week · Requests · Setup, like Schedule. */
export function TeamHours({ initialLocationId, initialWeek, addRecord, onFix, onPeople }: TeamHoursProps) {
  const [week, setWeek] = useState(() => initialWeek && /^\d{4}-\d{2}-\d{2}$/u.test(initialWeek) ? mondayOf(Date.parse(`${initialWeek}T12:00:00`)) : mondayOf(Date.now()));
  const [data, setData] = useState<HoursWeek | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [thisWeek] = useState(() => mondayOf(Date.now()));
  const [location, setLocation] = useState(initialLocationId);
  const [tab, setTab] = useState<"week" | "requests" | "setup">("week");
  const [show, setShow] = useState<"all" | "attention">("all");
  const [open, setOpen] = useState<string | null>(null);
  const [day, setDay] = useState<{ person: string; index: number } | null>(null);
  const [adding, setAdding] = useState(false);
  const [forcing, setForcing] = useState<HoursPerson | null>(null);
  const [reload, setReload] = useState(0);
  const refresh = useCallback(() => setReload((value) => value + 1), []);
  // Home's "asked to change a day" opens straight on Requests.
  useEffect(() => { const first = window.setTimeout(() => { if (new URLSearchParams(window.location.search).get("tab") === "requests") setTab("requests"); }, 0); return () => window.clearTimeout(first); }, []);
  useEffect(() => {
    let live = true;
    apiGet<HoursWeek>(`/api/v1/hours/team?week=${week}`).then((value) => { if (live) { setData(value); setError(null); } })
      .catch((problem: unknown) => { if (live) setError(problem instanceof Error ? problem.message : "Team hours could not be loaded."); });
    return () => { live = false; };
  }, [week, reload]);

  const locations = useMemo(() => data?.locations ?? [], [data]);
  const scoped = useMemo(() => (data?.people ?? []).filter((item) => location === "" || !locations.some((place) => place.id === location) || item.location_id === location), [data, location, locations]);
  // FIN-06: two people with the same name are told apart.
  const labels = useMemo(() => personLabels(data?.people ?? []), [data]);
  const rows = scoped.filter((item) => show === "all" || needsAttention(item));
  const sum = (pick: (item: HoursPerson) => number, list = rows) => list.reduce((total, item) => total + pick(item), 0);
  const clocked = scoped.filter((item) => item.clock !== null);
  const waitingCount = sum((item) => item.request_count, scoped);
  const detail = scoped.find((item) => item.employee_location_id === open) ?? null;
  const dayPerson = day ? scoped.find((item) => item.employee_location_id === day.person) ?? null : null;
  const dayCell = dayPerson && day ? weekCells(dayPerson, week)[day.index] ?? null : null;
  const canSettings = locations.some((item) => item.can_change_settings);
  const end = shiftWeek(week, 6);
  const download = () => {
    const blob = new Blob([csv(rows, week)], { type: "text/csv" }), link = document.createElement("a");
    link.href = URL.createObjectURL(blob); link.download = `team-hours-${week}.csv`; link.click(); URL.revokeObjectURL(link.href);
  };
  const openRequestDay = (item: HoursRequestItem) => {
    const index = WEEKDAYS.findIndex((_, n) => shiftWeek(mondayOf(Date.parse(`${dateIn(item.starts_at, item.timezone)}T12:00:00`)), n) === dateIn(item.starts_at, item.timezone));
    setWeek(mondayOf(Date.parse(`${dateIn(item.starts_at, item.timezone)}T12:00:00`))); setTab("week"); setDay({ person: item.employee_location_id, index: Math.max(0, index) });
  };
  const tabs: [typeof tab, string][] = [["week", "Week"], ["requests", waitingCount > 0 ? `Requests · ${waitingCount}` : "Requests"], ...(canSettings || onPeople ? [["setup", "Setup"] as [typeof tab, string]] : [])];

  return <section className="team-hours hp-page" aria-labelledby="team-hours-h">
    <div className="hp-head">
      <div><h1 id="team-hours-h">Hours</h1><p>Who worked, against the published schedule. Your own hours are under My hours.</p></div>
      <div className="hp-head__actions">
        {tab === "week" && <button type="button" className="hp-button hp-button--secondary hp-desk-only" onClick={download}>Download CSV</button>}
        {addRecord && <button type="button" className="hp-button" onClick={() => setAdding(true)}>+ Add a record</button>}
      </div>
    </div>
    <nav className="hp-tabs" aria-label="Hours views">{tabs.map(([id, label]) => <button key={id} type="button" aria-current={tab === id ? "page" : undefined} onClick={() => setTab(id)}>{label}</button>)}</nav>
    {error && <p role="alert" className="module-message module-message--error">{error}</p>}
    <div className="hp-bar">
      <div className="hp-nav">
        <button type="button" className="hp-square" aria-label="Previous week" onClick={() => setWeek(shiftWeek(week, -7))}>‹</button>
        <strong>{dayLabel(`${week}T12:00:00Z`, "UTC")} – {dayLabel(`${end}T12:00:00Z`, "UTC")}<span className="hp-nav__sub">{week === thisWeek ? "This week" : week < thisWeek ? "Past week" : "Coming week"}</span></strong>
        <button type="button" className="hp-square" aria-label="Next week" onClick={() => setWeek(shiftWeek(week, 7))}>›</button>
        {week !== thisWeek && <button type="button" className="hp-link" onClick={() => setWeek(thisWeek)}>This week</button>}
      </div>
      <div className="hp-pills">
        {locations.length > 1 && <label className="visually-hidden" htmlFor="hours-location">Location</label>}
        {locations.length > 1 && <select id="hours-location" className="hp-pill" value={locations.some((item) => item.id === location) ? location : ""} onChange={(event) => setLocation(event.target.value)}>
          <option value="">All my locations</option>{locations.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select>}
        {tab === "week" && <><button type="button" className="hp-pill" aria-pressed={show === "all"} onClick={() => setShow("all")}>Everyone · {scoped.length}</button>
          <button type="button" className="hp-pill" aria-pressed={show === "attention"} onClick={() => setShow("attention")}>Needs a look · {scoped.filter(needsAttention).length}</button></>}
      </div>
    </div>
    {data === null && error === null && <p role="status">Loading team hours…</p>}

    {tab === "week" && <>
      {clocked.length > 0 && <section className="hours-now module-stack" aria-label="Clocked in now">{clocked.map((item) => item.clock && <div key={item.employee_location_id} className="hp-now hours-now__chip">
        <span><strong>{item.name}</strong> {item.clock.overdue ? `is still clocked in — the shift ended ${clockTime(item.clock.shift_ends_at, item.timezone)}` : item.clock.on_break ? "is on a break" : `clocked in ${clockTime(item.clock.started_at, item.timezone)} · until ${clockTime(item.clock.shift_ends_at, item.timezone)}`}{locations.length > 1 ? ` · ${item.location_name}` : ""}</span>
        {item.clock.id && <button type="button" onClick={() => setForcing(item)}>Clock out {firstName(item.name)}</button>}</div>)}</section>}
      {data && <div className="hp-tiles" aria-label="Week totals">
        <div className="hp-tile hp-tile--accent"><span>Paid so far</span><strong>{duration(sum((item) => Number(item.paid_seconds)))}</strong><small>of {duration(sum((item) => Number(item.planned_seconds)))} planned</small></div>
        <div className="hp-tile hp-tile--warn"><span>Late arrivals</span><strong>{sum((item) => item.late_count)}</strong><small>within {locations.map((item) => `${item.on_time_minutes} min`).filter((value, index, all) => all.indexOf(value) === index).join(", ")} counts as on time</small></div>
        <div className="hp-tile hp-tile--bad"><span>Shifts with no time</span><strong>{sum((item) => item.missing_count)}</strong><small>no clock-in recorded</small></div>
        <div className="hp-tile hp-tile--wait"><span>Requests waiting</span><strong>{waitingCount}</strong><small><button type="button" className="hp-link" onClick={() => setTab("requests")}>Review</button></small></div>
      </div>}
      {data && <div className="hp-legend" aria-hidden="true"><span><i style={{ background: "var(--success-bg)" }} />On time</span><span><i style={{ background: "var(--warning-bg)", border: "1px solid #e6b866" }} />Late or short</span>
        <span><i style={{ background: "var(--danger-bg)" }} />No time</span><span><i style={{ background: "var(--info-bg)", border: "1px dashed #9bb4d1" }} />Asked to add</span><span><i style={{ background: "#f4f6f7", border: "1px dashed #d5dbe0" }} />Planned</span></div>}
      {data && (rows.length === 0 ? <p className="field-note">{scoped.length === 0 ? "No shifts or time this week." : "Nobody matches these filters."}</p> : <div className="hp-table-wrap">
        <table className="hp-table hp-table--week hours-table">
          <caption className="visually-hidden">Team hours, week of {week}</caption>
          <thead><tr><th scope="col" style={{ width: "20%" }}>Person</th>{WEEKDAYS.map((name, index) => <th key={name} scope="col" className="hp-day-head">{name} {Number(shiftWeek(week, index).slice(8))}</th>)}
            <th scope="col" className="hp-num">Paid</th><th scope="col" className="hp-num">Planned</th><th scope="col">Needs a look</th></tr></thead>
          <tbody>{rows.map((item) => { const cells = weekCells(item, week); return <tr key={item.employee_location_id}>
            <th scope="row"><button type="button" className="hp-person" onClick={() => setOpen(item.employee_location_id)} aria-label={`${labels.get(item.person_id) ?? item.name} at ${item.location_name}: days`}>
              <span className="hp-avatar" aria-hidden="true">{initials(item.name)}</span>
              <span><strong>{labels.get(item.person_id) ?? item.name}</strong>{item.virtual && <> <span className="ve-tag">Virtual</span></>}<small>{locations.length > 1 ? `${item.location_name} · ` : ""}{duration(item.paid_seconds)} paid of {duration(item.planned_seconds)}</small></span></button></th>
            {cells.map((cell, index) => <td key={WEEKDAYS[index]} data-day={WEEKDAYS[index]}>
              <button type="button" className={`hp-day hp-day--${cell.tone}`} disabled={cell.tone === "off"} onClick={() => setDay({ person: item.employee_location_id, index })}
                aria-label={`${dayLabel(`${shiftWeek(week, index)}T12:00:00Z`, "UTC")}: ${cell.tone === "off" ? "no shift" : cell.text}`}>{cell.text}</button></td>)}
            <td className="hp-num hp-desk-only"><strong>{duration(item.paid_seconds)}</strong></td>
            <td className="hp-num hp-desk-only">{duration(item.planned_seconds)}</td>
            <td className="hp-desk-only"><Attention person={item} /></td>
          </tr>; })}</tbody>
        </table>
      </div>)}
      {data && <p className="hp-muted">Click a day to see the times and fix them; click a name for the whole week. “On time” means within each location&apos;s on-time minutes ({locations.map((item) => `${item.name}: ${item.on_time_minutes} min`).join(", ")}). Paid time uses the scheduled time there; a late clock-in is still marked.</p>}
    </>}

    {tab === "requests" && <AutoAsks locationId={locations.some((item) => item.id === location) ? location : ""} onChanged={refresh} />}
    {tab === "requests" && <RequestsView week={week} location={locations.some((item) => item.id === location) ? location : ""} onChanged={refresh} onOpenDay={openRequestDay} />}
    {tab === "setup" && <div className="hp-grid-2">
      <div className="hp-col">{canSettings && <ClockRules locations={locations} initial={location} onSaved={refresh} />}
        {locations.filter((item) => location === "" || !locations.some((place) => place.id === location) || item.id === location).map((item) => <StoreAutoClock key={item.id} locationId={item.id} locationName={item.name} />)}</div>
      <section className="hp-card" aria-label="Who works here"><div className="hp-card__head"><h2>Who works here</h2>{onPeople && <button type="button" className="hp-button hp-button--small" onClick={onPeople}>+ Add someone</button>}</div>
        {scoped.length === 0 ? <p className="field-note">Nobody has shifts or time this week.</p> : <ul className="hp-list">{[...new Map(scoped.map((item) => [item.employee_location_id, item])).values()].map((item) =>
          <li key={item.employee_location_id}><span className="hp-avatar" aria-hidden="true">{initials(item.name)}</span><span><strong>{labels.get(item.person_id) ?? item.name}</strong><small>{item.location_name}</small></span>
            {onPeople && <button type="button" className="hp-link" onClick={onPeople}>Change</button>}</li>)}</ul>}
        <p className="hp-muted">People with shifts or time this week. Add someone, or change where they work, in Work locations.</p>
      </section>
    </div>}

    {detail !== null && <ModalDialog panel title={detail.name} sub={`${dayLabel(`${week}T12:00:00Z`, "UTC")} – ${dayLabel(`${end}T12:00:00Z`, "UTC")} · ${detail.location_name}`} onClose={() => setOpen(null)}>
      <div className="pnc-trio hours-trio"><div><span>Planned</span><strong>{duration(detail.planned_seconds)}</strong></div><div><span>Recorded</span><strong>{duration(detail.worked_seconds)}</strong></div>
        <div><span>Paid time</span><strong>{duration(detail.paid_seconds)}</strong></div></div>
      <p className="field-note">Paid time uses the scheduled time when a day is within {detail.on_time_minutes} minutes.</p>
      <DayList person={detail} {...(onFix ? { onFix: (item: HoursDay) => { const record = item.records[0]; if (record) { setOpen(null); onFix(detail.location_id, record, item); } } } : {})} />
      {detail.requests.length > 0 && <section className="pnc-section" aria-label="Extra-time requests"><h3>Extra-time requests</h3>
        <ul className="hours-asks">{detail.requests.map((ask) => <RequestRow key={ask.id} ask={ask} person={detail} onDecided={refresh} />)}</ul></section>}
    </ModalDialog>}
    {dayPerson && dayCell && day && dayCell.tone !== "off" && <DayPanel person={dayPerson} date={shiftWeek(week, day.index)} cell={dayCell} onClose={() => setDay(null)} onChanged={() => { setDay(null); refresh(); }} {...(onFix ? { onFix } : {})} />}
    {forcing !== null && forcing.clock !== null && <ForceClockOut person={forcing} onClose={() => setForcing(null)} onDone={() => { setForcing(null); refresh(); }} />}
    {adding && addRecord && <ModalDialog title="Add a record" sub="Time for someone who could not clock in." onClose={() => { setAdding(false); refresh(); }} wide>{addRecord}</ModalDialog>}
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
  return <ModalDialog panel title={`Clock out ${person.name}`} sub={`Clocked in ${clockTime(clock.started_at, tz)} · shift ends ${clockTime(clock.shift_ends_at, tz)}`} onClose={onClose}>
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
