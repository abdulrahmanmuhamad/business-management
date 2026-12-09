'use client';
import { KeptForm, forgetKept, usePendingFinalization, finalizationUnconfirmed } from "../form-session";
import { useState, type FormEvent } from 'react';
import { apiSend, idempotencyKey, type ApiRecord } from '../module-client-utils';
import { calendarLabel, localDate, monday, moveDate } from '../../lib/employee-presentation';

/** Takes the person off one published shift. The server refuses when time, entries or reports are already recorded on it. */
function RemoveShift({ locationId, shift, onRemoved }: { readonly locationId: string; readonly shift: ApiRecord; readonly onRemoved: () => void | Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const finalization = usePendingFinalization('schedule.shift-removal', locationId, String(shift.id));
  const blocked = busy || finalization.pending;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reason = String(new FormData(event.currentTarget).get('reason') ?? '').trim();
    if (reason === '') { setMessage('Give a short reason.'); return; }
    const pendingToken = finalization.begin(); if (pendingToken === null) return;
    setBusy(true); setMessage('');
    try {
      await apiSend(`/api/v1/locations/${locationId}/shift-removal`, 'POST', { assignment_id: String(shift.id), expected_version: Number(shift.version), reason }, idempotencyKey('shift-removal'));
      setOpen(false);
      await onRemoved();
    } catch (error) { finalization.fail(pendingToken); setMessage(error instanceof Error ? error.message : 'The shift was not removed.'); }
    finally { finalization.end(pendingToken); setBusy(false); }
  }
  if (!open) return <button type="button" className="module-button module-button--secondary team-calendar-remove" onClick={() => { setOpen(true); setMessage(''); }}>Remove from this shift</button>;
  return <KeptForm kind="schedule.shift-removal" locationId={locationId} label="Shift removal" record={String(shift.id)} className="team-calendar-remove-form" onSubmit={event => void submit(event)} aria-label="Remove from this shift">
    <label className="form-field"><span>Reason</span><input name="reason" readOnly={blocked} maxLength={500} required placeholder="Added twice by mistake" /></label>
    <p className="field-note">Only possible while nothing is recorded on the shift. The shift stays in the history.</p>
    {finalization.failed && message === '' && <p className="module-message module-message--error" role="alert">{finalizationUnconfirmed}</p>}
    {message !== '' && <p className="module-message module-message--error" role="alert">{message}</p>}
    <div className="button-cluster"><button type="submit" className="module-button" disabled={blocked}>Remove</button><button type="button" className="module-button module-button--secondary" disabled={blocked} onClick={() => { forgetKept(`schedule.shift-removal:${String(shift.id)}`, { locationId }, false); setOpen(false); }}>Cancel</button></div>
  </KeptForm>;
}

export function TeamCalendar({ assignments, employees, timezone, locationName, initialDate = "", locationId = "", canRemove = false, onRemoved }: { readonly assignments: readonly ApiRecord[]; readonly employees: readonly ApiRecord[]; readonly timezone: string; readonly locationName: string; readonly initialDate?: string; readonly locationId?: string; readonly canRemove?: boolean; readonly onRemoved?: () => void | Promise<void> }) {
  const [week, setWeek] = useState(() => monday(initialDate || localDate(new Date(), timezone)));
  const days = Array.from({ length: 7 }, (_, index) => moveDate(week, index));
  const active = assignments.filter(item => item.state === 'published' && typeof item.starts_at === 'string' && typeof item.ends_at === 'string').toSorted((a, b) => Date.parse(String(a.starts_at)) - Date.parse(String(b.starts_at)) || String(a.id).localeCompare(String(b.id)));
  const subjects = [...new Set(active.filter(item => localDate(String(item.starts_at), timezone) <= moveDate(week, 6) && localDate(new Date(Date.parse(String(item.ends_at)) - 1), timezone) >= week).map(item => String(item.subject_membership_id)))];
  const label = (id: string) => String(employees.find(item => item.membership_id === id)?.label ?? `Employee ${id.slice(0, 8)}`);
  const time = (value: unknown) => new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit' }).format(new Date(String(value)));
  return <section className="module-card team-calendar"><div className="section-heading-row"><div><h2>Team week</h2><p>{locationName} · {timezone} · Published shifts</p></div><div className="button-cluster"><button type="button" className="module-button module-button--secondary" onClick={() => setWeek(moveDate(week, -7))}>Previous week</button><button type="button" className="module-button module-button--secondary" onClick={() => setWeek(monday(initialDate || localDate(new Date(), timezone)))}>This week</button><button type="button" className="module-button module-button--secondary" onClick={() => setWeek(moveDate(week, 7))}>Next week</button></div></div><p aria-live="polite">{calendarLabel(week)} – {calendarLabel(moveDate(week, 6))}, {week.slice(0, 4)}</p>
    {subjects.length === 0 && <p>No published team shifts for this week.</p>}
    <div className="team-calendar-scroll" role="region" aria-label="Weekly employee calendar" tabIndex={0}><div className="team-calendar-grid"><div className="team-calendar-heading">Employee</div>{days.map(date => <div className="team-calendar-heading" key={date}>{calendarLabel(date, true)}</div>)}
      {subjects.map(subject => <div className="team-calendar-row" key={subject}><strong>{label(subject)}</strong>{days.map(date => <section key={date} aria-label={`${label(subject)}, ${calendarLabel(date, true)}`}><h3>{calendarLabel(date, true)}</h3>{active.filter(item => String(item.subject_membership_id) === subject && localDate(String(item.starts_at), timezone) <= date && localDate(new Date(Date.parse(String(item.ends_at)) - 1), timezone) >= date).map(item => <details className={`team-calendar-shift${localDate(String(item.starts_at), timezone) < date ? ' team-calendar-shift--continued' : ''}`} key={String(item.id)}><summary>{localDate(String(item.starts_at), timezone) < date ? `Until ${time(item.ends_at)} · from the previous night` : `${time(item.starts_at)} – ${time(item.ends_at)}${localDate(String(item.ends_at), timezone) > date ? ' · Overnight' : ''}`}</summary><p>{String(item.starts_at)} – {String(item.ends_at)}</p><p>Revision {String(item.version)} · {Array.isArray(item.responsibilities) ? item.responsibilities.join(', ') : 'Published shift'}</p>{canRemove && locationId !== '' && onRemoved !== undefined ? <RemoveShift locationId={locationId} shift={item} onRemoved={onRemoved} /> : null}</details>)}</section>)}</div>)}
    </div></div><p className="field-note">Open a shift for exact times and responsibilities. Published shifts show planned hours and do not verify attendance.</p>
  </section>;
}
