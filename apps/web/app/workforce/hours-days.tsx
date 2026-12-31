"use client";

import type { HoursDay, HoursPerson } from "@bm/database";
import { clockTime, duration } from "./clock-panel";
import { coveredMs, markExtraTime, mergeSpans, type Span } from "../../lib/extra-time-days";

/** "Mon, Nov 9" in the location's time zone. */
export function dayLabel(value: string | null, timezone: string): string {
  if (!value) return "";
  try { return new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short", month: "short", day: "numeric" }).format(new Date(value)); }
  catch { return value.slice(0, 10); }
}
export function lateMinutes(day: HoursDay): number { return day.late_seconds === null ? 0 : Math.floor(Number(day.late_seconds) / 60); }
export function earlyLeaveMinutes(day: HoursDay): number { return day.early_leave_seconds === null ? 0 : Math.floor(Number(day.early_leave_seconds) / 60); }

/** The badges for one day: Late 3m, Left 20m early, Missing, Still clocked in… */
export function DayBadges({ day, onTime }: { readonly day: HoursDay; readonly onTime: number }) {
  const late = lateMinutes(day), early = earlyLeaveMinutes(day);
  const badges: { text: string; tone: string }[] = [];
  if (day.status === "absent") badges.push({ text: "Didn't come", tone: "danger" });
  if (day.auto && (day.status === "recorded" || day.status === "absent")) badges.push(day.auto_changed_by ? { text: `Changed by ${day.auto_changed_by}`, tone: "warn" } : { text: "Counted from schedule", tone: "info" });
  if (day.auto && day.auto_changed_by) return <span className="hours-badges">{badges.map((badge) => <span key={badge.text} className={`hours-badge hours-badge--${badge.tone}`}>{badge.text}</span>)}</span>;
  if (day.status === "missing") badges.push({ text: "No time recorded", tone: "danger" });
  if (day.status === "not_clocked_in") badges.push({ text: "Not clocked in", tone: "warn" });
  if (day.status === "still_clocked_in") badges.push({ text: "Still clocked in", tone: "warn" });
  if (day.status === "on_shift") badges.push({ text: "On shift", tone: "info" });
  if (day.status === "planned") badges.push({ text: "Planned", tone: "quiet" });
  if (day.kind === "extra") badges.push({ text: "Extra time", tone: "info" });
  if (day.auto_stop === "auto") badges.push({ text: "Auto clocked out", tone: "warn" });
  if (day.auto_stop === "forced") badges.push({ text: "Clocked out by a manager", tone: "info" });
  if (late >= 1) badges.push({ text: `Late ${late}m`, tone: "warn" });
  if (early > onTime) badges.push({ text: `Left ${early}m early`, tone: "warn" });
  if (day.status === "recorded" && !day.auto && day.recorded_start !== null && late < 1 && early <= onTime) badges.push({ text: "On time", tone: "ok" });
  return <span className="hours-badges">{badges.map((badge) => <span key={badge.text} className={`hours-badge hours-badge--${badge.tone}`}>{badge.text}</span>)}</span>;
}

const ms = (value: string | null) => value === null ? Number.NaN : Date.parse(value);
const spanOf = (start: string | null, end: string | null): Span | null => { const a = ms(start), b = ms(end); return Number.isFinite(a) && Number.isFinite(b) && b > a ? [a, b] : null; };

/** One shift day with the extra time asked or approved on it, every hour counted once (owner, 17 Dec 2026). */
export interface DayView {
  readonly day: HoursDay;
  readonly index: number;
  /** The clock (or approved extra on its own day) part. */
  readonly clock: Span | null;
  readonly approved: readonly { readonly span: Span; readonly seconds: number }[];
  readonly waiting: readonly { readonly id: string; readonly span: Span; readonly reason: string }[];
  /** Seconds counted for the day: clock plus approved time not already on the clock. */
  readonly totalSeconds: number | null;
  /** The day's total if every waiting part is approved. */
  readonly ifApprovedSeconds: number;
}

export function dayViews(person: HoursPerson, showPaid = true): DayView[] {
  const marks = markExtraTime(person.days, person.requests, person.timezone);
  const views: DayView[] = [];
  for (const [index, day] of person.days.entries()) {
    if (marks.folded.has(index)) continue;
    const clock = spanOf(day.recorded_start, day.recorded_end) ?? (day.clock_started_at ? spanOf(day.clock_started_at, new Date().toISOString()) : null);
    const approved = (marks.approved.get(index) ?? []).flatMap((position) => {
      const item = person.days[position], span = item ? spanOf(item.recorded_start, item.recorded_end) : null;
      return item && span ? [{ span, seconds: Number(showPaid ? item.paid_seconds : item.worked_seconds) }] : [];
    });
    const waiting = (marks.waiting.get(index) ?? []).flatMap((ask) => { const span = spanOf(ask.starts_at, ask.ends_at); return span ? [{ id: ask.id, span, reason: ask.reason }] : []; });
    const clockSeconds = day.recorded_start ? Number(showPaid ? day.paid_seconds : day.worked_seconds) : null;
    // Approved time over the clock (saved before migration 268) is counted once.
    const approvedSpans = mergeSpans(approved.map((item) => item.span));
    const approvedSeconds = approved.reduce((total, item) => total + item.seconds, 0) - (clock ? coveredMs(clock, approvedSpans) / 1000 : 0);
    const base = clockSeconds === null && approved.length === 0 ? (day.planned_start && !day.recorded_start ? Number(day.planned_seconds) : null) : (clockSeconds ?? 0) + Math.max(0, approvedSeconds);
    const known = [...(clock ? [clock] : []), ...approvedSpans];
    const extra = waiting.reduce((total, item) => total + (item.span[1] - item.span[0] - coveredMs(item.span, known)) / 1000, 0);
    views.push({ day, index, clock, approved, waiting, totalSeconds: base, ifApprovedSeconds: (clockSeconds ?? 0) + Math.max(0, approvedSeconds) + Math.max(0, extra) });
  }
  return views;
}

/** Seconds counted for the week, each hour once. */
export function weekSeconds(person: HoursPerson, showPaid = true): number {
  return dayViews(person, showPaid).reduce((total, view) => total + (view.day.recorded_start || view.approved.length > 0 ? view.totalSeconds ?? 0 : 0), 0);
}

function DayBar({ view }: { readonly view: DayView }) {
  const all = [...(view.clock ? [view.clock] : []), ...view.approved.map((item) => item.span), ...view.waiting.map((item) => item.span)];
  const from = Math.min(...all.map((span) => span[0])), to = Math.max(...all.map((span) => span[1])), width = to - from;
  if (!(width > 0)) return null;
  const place = (span: Span) => ({ left: `${((span[0] - from) / width) * 100}%`, width: `${((span[1] - span[0]) / width) * 100}%` });
  return <div className="day-bar" aria-hidden="true">
    {view.waiting.map((item) => <span key={item.id} className="day-bar__part day-bar__part--waiting" style={place(item.span)} />)}
    {view.approved.map((item, at) => <span key={`a${at}`} className="day-bar__part day-bar__part--approved" style={place(item.span)} />)}
    {view.clock && <span className="day-bar__part day-bar__part--clock" style={place(view.clock)} />}
  </div>;
}

const range = (span: Span, tz: string) => `${clockTime(new Date(span[0]).toISOString(), tz)} – ${clockTime(new Date(span[1]).toISOString(), tz)}`;
const length = (span: Span) => duration(String((span[1] - span[0]) / 1000));

/** One card per shift day: the clock, extra time added or waiting on it, one total (canvas "The day after, counted once"). */
export function DayList({ person, onFix, onLonger, onAsk, asked = [], showPaid = true }: { /** A day counted from the schedule: ask to change it. */ readonly onAsk?: (day: HoursDay) => void; readonly asked?: readonly string[]; readonly person: HoursPerson; readonly onFix?: (day: HoursDay) => void; readonly onLonger?: (day: HoursDay) => void; readonly showPaid?: boolean }) {
  const tz = person.timezone;
  if (person.days.length === 0) return <p className="field-note">No shifts this week.</p>;
  const views = dayViews(person, showPaid);
  const barred = views.some((view) => view.approved.length > 0 || view.waiting.length > 0);
  const started = (day: HoursDay) => day.status !== "planned";
  return <>
    <ul className="hours-days">
      {views.map((view) => {
        const { day } = view;
        const paidDiffers = day.recorded_start !== null && day.paid_seconds !== day.worked_seconds;
        return <li key={`${day.shift_id ?? "extra"}-${view.index}`} className={`hours-day${view.waiting.length > 0 ? " hours-day--asked" : ""}`}>
          <div className="hours-day__top"><strong>{dayLabel(day.planned_start ?? day.recorded_start, tz)}{day.kind === "extra" ? " · extra" : ""}</strong>
            <span className="hours-day__hours">{view.totalSeconds === null ? "" : duration(String(view.totalSeconds))}</span></div>
          {(view.approved.length > 0 || view.waiting.length > 0) && <DayBar view={view} />}
          <dl className="hours-day__rows">
            {day.planned_start && !day.recorded_start && <div><dt>Planned</dt><dd>{clockTime(day.planned_start, tz)} – {clockTime(day.planned_end, tz)}</dd></div>}
            {day.recorded_start && view.clock && <div><dt>{day.kind === "extra" ? "Approved" : day.auto ? "Counted" : "Clock"}</dt><dd>{range(view.clock, tz)} · {length(view.clock)}</dd></div>}
            {!day.recorded_start && day.clock_started_at && <div><dt>Clock</dt><dd>Clocked in {clockTime(day.clock_started_at, tz)}</dd></div>}
            {Number(day.break_seconds) > 0 && <div><dt>Break</dt><dd>{duration(day.break_seconds)}</dd></div>}
            {showPaid && paidDiffers && <div><dt>Paid</dt><dd>{Number(day.paid_seconds) > Number(day.worked_seconds) ? `as scheduled, within ${person.on_time_minutes} min` : "as recorded"}</dd></div>}
            {view.approved.map((item, at) => <div key={`a${at}`} className="hours-day__row--approved"><dt>Added, approved</dt><dd>{range(item.span, tz)} · {length(item.span)}</dd></div>)}
            {view.waiting.map((item) => <div key={item.id} className="hours-day__row--waiting"><dt>Asked, waiting</dt><dd>{range(item.span, tz)} · {length(item.span)}</dd></div>)}
          </dl>
          <div className="hours-day__foot"><span className="hours-badges"><DayBadges day={day} onTime={person.on_time_minutes} />
            {view.approved.length > 0 && <span className="hours-badge hours-badge--approved">Time fixed · approved</span>}
            {view.waiting.length > 0 && <span className="hours-badge hours-badge--asked">Time fix waiting · {duration(String(view.ifApprovedSeconds))} if approved</span>}</span>
            {onAsk && day.auto && day.kind === "shift" && day.shift_id !== null && started(day) && (asked.includes(day.shift_id) ? <span className="hours-badge hours-badge--asked">Change asked, waiting</span> : <button type="button" className="text-link pnc-days__csv" onClick={() => onAsk(day)}>Ask to change this day</button>)}
            {onLonger && !day.auto && day.kind === "shift" && started(day) && view.waiting.length === 0 && <button type="button" className="text-link pnc-days__csv" onClick={() => onLonger(day)}>Fix my time</button>}
            {onFix && day.records.length > 0 && <button type="button" className="text-link pnc-days__csv" onClick={() => onFix(day)}>Fix this time</button>}</div>
        </li>;
      })}
    </ul>
    {barred && <p className="day-bar-key"><span><i className="day-bar-key__clock" /> Clock</span><span><i className="day-bar-key__approved" /> Added, approved</span><span><i className="day-bar-key__waiting" /> Asked, waiting (not counted yet)</span></p>}
  </>;
}
