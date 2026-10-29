'use client';
import { useState } from 'react';
import type { ApiRecord } from '../module-client-utils';
import { calendarLabel, localDate, monday, moveDate } from '../../lib/employee-presentation';

export function TeamCalendar({ assignments, employees, timezone, locationName, initialDate = "" }: { readonly assignments: readonly ApiRecord[]; readonly employees: readonly ApiRecord[]; readonly timezone: string; readonly locationName: string; readonly initialDate?: string }) {
  const [week, setWeek] = useState(() => monday(initialDate || localDate(new Date(), timezone)));
  const days = Array.from({ length: 7 }, (_, index) => moveDate(week, index));
  const active = assignments.filter(item => item.state === 'published' && typeof item.starts_at === 'string' && typeof item.ends_at === 'string').toSorted((a, b) => Date.parse(String(a.starts_at)) - Date.parse(String(b.starts_at)) || String(a.id).localeCompare(String(b.id)));
  const subjects = [...new Set(active.filter(item => localDate(String(item.starts_at), timezone) <= moveDate(week, 6) && localDate(new Date(Date.parse(String(item.ends_at)) - 1), timezone) >= week).map(item => String(item.subject_membership_id)))];
  const label = (id: string) => String(employees.find(item => item.membership_id === id)?.label ?? `Employee ${id.slice(0, 8)}`);
  const time = (value: unknown) => new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit' }).format(new Date(String(value)));
  return <section className="module-card team-calendar"><div className="section-heading-row"><div><h2>Team week</h2><p>{locationName} · {timezone} · Published shifts</p></div><div className="button-cluster"><button type="button" className="module-button module-button--secondary" onClick={() => setWeek(moveDate(week, -7))}>Previous week</button><button type="button" className="module-button module-button--secondary" onClick={() => setWeek(monday(initialDate || localDate(new Date(), timezone)))}>This week</button><button type="button" className="module-button module-button--secondary" onClick={() => setWeek(moveDate(week, 7))}>Next week</button></div></div><p aria-live="polite">{calendarLabel(week)} – {calendarLabel(moveDate(week, 6))}, {week.slice(0, 4)}</p>
    {subjects.length === 0 && <p>No published team shifts for this week.</p>}
    <div className="team-calendar-scroll" role="region" aria-label="Weekly employee calendar" tabIndex={0}><div className="team-calendar-grid"><div className="team-calendar-heading">Employee</div>{days.map(date => <div className="team-calendar-heading" key={date}>{calendarLabel(date, true)}</div>)}
      {subjects.map(subject => <div className="team-calendar-row" key={subject}><strong>{label(subject)}</strong>{days.map(date => <section key={date} aria-label={`${label(subject)}, ${calendarLabel(date, true)}`}><h3>{calendarLabel(date, true)}</h3>{active.filter(item => String(item.subject_membership_id) === subject && localDate(String(item.starts_at), timezone) <= date && localDate(new Date(Date.parse(String(item.ends_at)) - 1), timezone) >= date).map(item => <details className="team-calendar-shift" key={String(item.id)}><summary>{time(item.starts_at)} – {time(item.ends_at)}{localDate(String(item.starts_at), timezone) < date ? ' · Continued' : localDate(String(item.ends_at), timezone) > date ? ' · Overnight' : ''}</summary><p>{String(item.starts_at)} – {String(item.ends_at)}</p><p>Revision {String(item.version)} · {Array.isArray(item.responsibilities) ? item.responsibilities.join(', ') : 'Published shift'}</p></details>)}</section>)}</div>)}
    </div></div><p className="field-note">Open a shift for exact times and responsibilities. Published shifts show planned hours and do not verify attendance.</p>
  </section>;
}
