"use client";

import type { HoursDay, HoursPerson, HoursWeek } from "@bm/database";
import { markExtraTime } from "../../lib/extra-time-days";
import { useEffect, useState } from "react";
import { apiGet } from "../module-client-utils";
import { duration, clockTime } from "./clock-panel";
import { DayList, dayLabel, weekSeconds } from "./hours-days";
import { mondayOf } from "./use-work-clock";
import { useRefreshSignal } from "../refresh-signal";
import { askAutoDay, AutoDayForm, useMyAutoClock } from "../virtual/auto-clock";
import { ModalDialog } from "../modal-dialog";
import { useToast } from "../toast";

const shiftWeek = (week: string, days: number) => { const date = new Date(`${week}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + days); return date.toISOString().slice(0, 10); };

/** The employee's week on My hours: each shift planned vs recorded, and extra-time requests waiting. */
export function MyWeek({ reloadKey, onAskExtra, onForgot }: { readonly reloadKey: number; readonly onAskExtra: (day: HoursDay | null, person: HoursPerson | null, people: readonly HoursPerson[]) => void; readonly onForgot: () => void }) {
  // Post-#240 audit CP23: this week follows the clock (checked again on every refresh signal); a week picked with the
  // arrows stays picked until the person comes back to this week.
  const signal = useRefreshSignal();
  const [opened] = useState(() => mondayOf(Date.now()));
  const thisWeek = signal.at > 0 ? mondayOf(signal.at) : opened;
  const [picked, setPicked] = useState<string | null>(null);
  const week = picked ?? thisWeek;
  const setWeek = (value: string) => setPicked(value === thisWeek ? null : value);
  const [data, setData] = useState<HoursWeek | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    apiGet<HoursWeek>(`/api/v1/me/hours?week=${week}`).then((value) => { if (live) { setData(value); setError(null); } })
      .catch((problem: unknown) => { if (live) setError(problem instanceof Error ? problem.message : "Your hours could not be loaded."); });
    return () => { live = false; };
  }, [week, reloadKey]);
  const toast = useToast(), [askKey, setAskKey] = useState(0), auto = useMyAutoClock(true, `${reloadKey}:${askKey}`), [asking, setAsking] = useState<{ readonly day: HoursDay; readonly person: HoursPerson } | null>(null);
  const waitingAsks = (auto?.asks ?? []).filter((ask) => ask.state === "waiting").map((ask) => ask.source_id);
  const people = data?.people ?? [];
  const sum = (pick: (value: (typeof people)[number]) => string | number) => people.reduce((total, person) => total + Number(pick(person)), 0);
  const waiting = sum((person) => person.request_count);
  const end = shiftWeek(week, 6);
  return <section className="my-week" aria-labelledby="my-week-h">
    <div className="my-week__head">
      <h2 id="my-week-h">{week === thisWeek ? "This week" : "Week"}</h2>
      <div className="my-week__nav">
        <button type="button" className="module-button module-button--secondary" aria-label="Previous week" onClick={() => setWeek(shiftWeek(week, -7))}>‹</button>
        <span>{dayLabel(`${week}T12:00:00Z`, "UTC")} – {dayLabel(`${end}T12:00:00Z`, "UTC")}</span>
        <button type="button" className="module-button module-button--secondary" aria-label="Next week" onClick={() => setWeek(shiftWeek(week, 7))}>›</button>
      </div>
    </div>
    {error && <p role="alert">{error}</p>}
    {auto !== null && auto.stores.length > 0 && <p className="ve-info"><strong>Your hours are counted from the schedule.</strong> You don’t need to clock in or out at {auto.stores.map((store) => store.name).join(", ")}.</p>}
    {asking !== null && <ModalDialog title={`Change ${dayLabel(asking.day.planned_start, asking.person.timezone)}`} sub="A manager or the owner decides." onClose={() => setAsking(null)}>
      <AutoDayForm day={asking.day} timeZone={asking.person.timezone} ask send={askAutoDay(asking.day.shift_id ?? "")} onDone={(text) => { toast.success(text); setAsking(null); setAskKey((key) => key + 1); }} /></ModalDialog>}
    <div className="hours-stats hours-stats--three" aria-label="Week totals">
      <div><span>Planned</span><strong>{duration(sum((person) => person.planned_seconds))}</strong></div>
      <div><span>Paid time</span><strong>{duration(String(people.reduce((total, person) => total + weekSeconds(person), 0)))}</strong></div>
      <div><span>Waiting</span><strong>{waiting}</strong></div>
    </div>
    {data && people.length === 0 && <p className="field-note">No shifts or time this week.</p>}
    {people.map((person) => <div key={person.employee_location_id} className="my-week__location">
      {people.length > 1 && <h3>{person.location_name}</h3>}
      <DayList person={person} onLonger={(day) => onAskExtra(day, person, people)} onAsk={(day) => setAsking({ day, person })} asked={waitingAsks} />
      {markExtraTime(person.days, person.requests, person.timezone).unmatched.length > 0 && <ul className="hours-requests">{markExtraTime(person.days, person.requests, person.timezone).unmatched.map((ask) => <li key={ask.id}>
        <span className="hours-badge hours-badge--quiet">Waiting</span> {dayLabel(ask.starts_at, person.timezone)} {clockTime(ask.starts_at, person.timezone)} – {clockTime(ask.ends_at, person.timezone)} · {duration(ask.seconds)} · “{ask.reason}”
      </li>)}</ul>}
    </div>)}
    <div className="my-week__buttons">
      <button type="button" className="module-button module-button--secondary" onClick={() => onAskExtra(null, people[0] ?? null, people)}>Ask for extra time</button>
      <button type="button" className="module-button module-button--secondary" onClick={onForgot}>I forgot to clock in or out</button>
    </div>
  </section>;
}
