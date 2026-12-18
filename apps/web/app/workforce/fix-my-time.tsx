"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { KeptForm } from "../form-session";
import type { HoursDay, HoursPerson } from "@bm/database";
import { Field } from "../form-field";
import { localInputIn } from "../../lib/shift-choices";
import { coveredMs, mergeSpans, missingSpans, type Span } from "../../lib/extra-time-days";
import { readDayWorkTimes, type DayWorkTimeErrors } from "../../lib/work-times-form";
import { clockTime, duration } from "./clock-panel";
import { dayLabel, dayViews } from "./hours-days";

export interface FixMyTimeBody { readonly employee_location_id: string; readonly starts_at: string; readonly ends_at: string; readonly breaks: readonly never[]; readonly reason: string }

const iso = (at: number) => new Date(at).toISOString();
const range = (span: Span, tz: string) => `${clockTime(iso(span[0]), tz)} – ${clockTime(iso(span[1]), tz)}`;
const seconds = (spans: readonly Span[]) => spans.reduce((total, [a, b]) => total + (b - a) / 1000, 0);
const ranges = (spans: readonly Span[], tz: string) => `${spans.map((span) => range(span, tz)).join(", ")} · ${duration(String(seconds(spans)))}`;
const localDate = (value: string | null, tz: string) => value ? localInputIn(value, tz).slice(0, 10) : "";
const nextDayLabel = (date: string) => { const at = Date.parse(`${date}T12:00:00Z`); return Number.isFinite(at) ? dayLabel(iso(at + 86_400_000), "UTC") : ""; };

/**
 * "Fix my time" (owner, 17 Dec 2026; canvas "Fix my time for a day"). The person enters the whole time they really
 * worked on a day; only the part not recorded (or already asked for) is sent for review, so no hour counts twice.
 */
export interface FixLocation { readonly id: string; readonly name: string; readonly timezone: string }

export function FixMyTime({ locations, people, person: initialPerson, day: initialDay, defaultDate, locationId, onSend, onSent }: {
  readonly locations: readonly FixLocation[]; readonly people: readonly HoursPerson[]; readonly person: HoursPerson | null; readonly day: HoursDay | null;
  readonly defaultDate: string; readonly locationId: string;
  readonly onSend: (body: FixMyTimeBody) => Promise<void>;
  /** After a send; `close` is false when the person typed more while it was sending (that typing stays, FX-06). */
  readonly onSent: (sentSeconds: number, close: boolean) => void;
}) {
  // The work locations can arrive after the form opens: until a location is chosen, use the first one as it loads
  // (otherwise the form kept "" and Send did nothing).
  const [chosenId, setPersonId] = useState(initialPerson?.employee_location_id ?? "");
  const personId = chosenId || (locations[0]?.id ?? people[0]?.employee_location_id ?? "");
  const person = people.find((item) => item.employee_location_id === personId) ?? (initialDay ? initialPerson : null);
  const tz = person?.timezone ?? locations.find((item) => item.id === personId)?.timezone ?? "UTC";
  const fixed = initialDay !== null;
  const [date, setDate] = useState(initialDay ? localDate(initialDay.planned_start ?? initialDay.recorded_start, tz) : defaultDate);
  const [from, setFrom] = useState(initialDay?.planned_start ? localInputIn(initialDay.planned_start, tz).slice(11, 16) : "");
  const [to, setTo] = useState(initialDay?.planned_end ? localInputIn(initialDay.planned_end, tz).slice(11, 16) : "");
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<DayWorkTimeErrors & { reason?: string }>({});
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const typed = useRef("");
  const typing = JSON.stringify([personId, date, from, to, reason]);
  useEffect(() => { typed.current = typing; }, [typing]);

  const view = person ? dayViews(person, false).find((item) => initialDay ? item.day === initialDay : localDate(item.day.planned_start ?? item.day.recorded_start, tz) === date) ?? null : null;
  const day = initialDay ?? view?.day ?? null;
  const recorded = mergeSpans([...(view?.clock ? [view.clock] : []), ...(view?.approved.map((item) => item.span) ?? [])]);
  const asked = mergeSpans(view?.waiting.map((item) => item.span) ?? []);
  const times = from && to && date ? readDayWorkTimes({ work_date: date, start_time: from, end_time: to, break_start_time: "", break_end_time: "" }, tz) : null;
  const want: Span | null = times?.ok ? [Date.parse(times.startsAt), Date.parse(times.endsAt)] : null;
  const missing = want ? missingSpans(want, [...recorded, ...asked]) : [];
  const missingSeconds = seconds(missing);
  const known = mergeSpans([...recorded, ...asked, ...missing]);
  const dayTotal = known.length > 0 ? coveredMs([Math.min(...known.map((s) => s[0])), Math.max(...known.map((s) => s[1]))], known) / 1000 : 0;
  const overnight = from !== "" && to !== "" && to < from;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const found: DayWorkTimeErrors & { reason?: string } = {};
    const read = readDayWorkTimes({ work_date: date, start_time: from, end_time: to, break_start_time: "", break_end_time: "" }, tz);
    if (!read.ok) Object.assign(found, read.errors);
    if (reason.trim() === "") found.reason = "Write a few words about what happened.";
    setErrors(found); setRefusal(null);
    if (Object.keys(found).length > 0 || personId === "") { const name = Object.keys(found)[0]; if (name) (event.currentTarget.elements.namedItem(name) as HTMLElement | null)?.focus(); return; }
    if (!read.ok) return;
    const parts = missingSpans([Date.parse(read.startsAt), Date.parse(read.endsAt)], [...recorded, ...asked]);
    if (parts.length === 0) return;
    const sent = typing;
    setBusy(true);
    try {
      for (const [a, b] of parts) await onSend({ employee_location_id: personId, starts_at: iso(a), ends_at: iso(b), breaks: [], reason: reason.trim() });
      onSent(seconds(parts), typed.current === sent);
    } catch (error) {
      setRefusal(error instanceof Error ? error.message : "Your time was not sent. Try again.");
    } finally { setBusy(false); }
  }

  const all = want ? [want, ...recorded, ...asked] : [...recorded, ...asked];
  const barFrom = all.length ? Math.min(...all.map((s) => s[0])) : 0, barTo = all.length ? Math.max(...all.map((s) => s[1])) : 0;
  const place = (span: Span) => ({ left: `${((span[0] - barFrom) / (barTo - barFrom)) * 100}%`, width: `${((span[1] - span[0]) / (barTo - barFrom)) * 100}%` });

  return <KeptForm kind="hours.own-extra" locationId={locationId} record={initialDay?.shift_id ?? undefined} label="Extra hours" className="fix-time" onSubmit={(event) => void submit(event)} noValidate>
    {refusal && <p className="fix-time__refusal" role="alert">{refusal}</p>}
    {!fixed && <Field label="Work location"><select name="employee_location_id" value={personId} onChange={(event) => setPersonId(event.currentTarget.value)}>
      {locations.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>}
    {!fixed && <Field label="Day you started" error={errors.work_date}><input name="work_date" type="date" value={date} max={defaultDate} onChange={(event) => setDate(event.currentTarget.value)} /></Field>}
    {(day?.planned_start || recorded.length > 0) && <dl className="fix-time__recorded">
      {day?.planned_start && <div><dt>Planned</dt><dd>{clockTime(day.planned_start, tz)} – {clockTime(day.planned_end, tz)}</dd></div>}
      {view?.clock && <div><dt>Recorded (clock)</dt><dd><strong>{range(view.clock, tz)} · {duration(String((view.clock[1] - view.clock[0]) / 1000))}</strong></dd></div>}
      {(view?.approved.length ?? 0) > 0 && <div><dt>Already added</dt><dd><strong>{ranges(view?.approved.map((item) => item.span) ?? [], tz)}</strong></dd></div>}
    </dl>}
    <div className="fix-time__ask">
      <p className="fix-time__question">When did you really work this day?</p>
      <p className="fix-time__hint">Enter your whole time, start to finish, not only the extra. We add only the part that isn&apos;t recorded yet.</p>
    </div>
    <div className="fix-time__times">
      <Field label="From" error={errors.start_time}><input name="start_time" type="time" value={from} onChange={(event) => setFrom(event.currentTarget.value)} /></Field>
      <Field label="To" error={errors.end_time}><input name="end_time" type="time" value={to} onChange={(event) => setTo(event.currentTarget.value)} /></Field>
    </div>
    {overnight && date && <p className="fix-time__next">Finishes the next day, {nextDayLabel(date)}.</p>}
    {want && <div className="fix-time__preview" aria-live="polite">
      {barTo > barFrom && <div className="day-bar" aria-hidden="true">
        {recorded.map((span, at) => <span key={`r${at}`} className="day-bar__part day-bar__part--clock" style={place(span)} />)}
        {asked.map((span, at) => <span key={`w${at}`} className="day-bar__part day-bar__part--waiting" style={place(span)} />)}
        {missing.map((span, at) => <span key={`m${at}`} className="day-bar__part day-bar__part--asking" style={place(span)} />)}
      </div>}
      <div><span>Already recorded</span><span>{recorded.length ? ranges(recorded, tz) : "Nothing yet"}</span></div>
      {asked.length > 0 && <div><span>Already asked, waiting</span><span>{ranges(asked, tz)}</span></div>}
      <div><strong>You&apos;re asking for</strong><strong>{missing.length ? ranges(missing, tz) : "Nothing"}</strong></div>
      {missing.length === 0 && <p className="fix-time__none">All of this time is already recorded or asked for. There is nothing to send.</p>}
      <div className="fix-time__total"><span>Day total if approved</span><strong>{duration(String(dayTotal))}</strong></div>
    </div>}
    <Field label="What happened?" error={errors.reason} required><textarea name="reason" rows={2} maxLength={4000} value={reason} onChange={(event) => setReason(event.currentTarget.value)} placeholder="For example: forgot to clock in at 7 PM" /></Field>
    <button className="module-button fix-time__send" type="submit" disabled={busy || (want !== null && missing.length === 0)}>
      {busy ? "Sending…" : want && missing.length > 0 ? `Send ${duration(String(missingSeconds))} for review` : "Send for review"}</button>
  </KeptForm>;
}
