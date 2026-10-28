'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, type PageResult } from './module-client-utils';
import { authorityLost, useAuthorizedRead } from './use-authorized-read';
import { calendarLabel, daySegments, localDate, locationColor, monday, moveDate, shiftsOnDate, shiftTime, type PersonalShift } from '../lib/employee-presentation';

export function usePersonalSchedule() {
  const [items, setItems] = useState<readonly PersonalShift[]>([]);
  const [loading, setLoading] = useState(true), [error, setError] = useState('');
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const g = ++generation.current;
    setLoading(true); setError('');
    try {
      let cursor: string | null = null;
      const seen = new Set<string>(), shifts: PersonalShift[] = [];
      do {
        const query: URLSearchParams = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) });
        const page: PageResult = await apiGet<PageResult>(`/api/v1/me/schedule?${query}`);
        if (g !== generation.current) return;
        shifts.push(...(page.items ?? []) as unknown as readonly PersonalShift[]);
        cursor = page.next_cursor ?? null;
        if (cursor && seen.has(cursor)) throw new Error('Schedule pagination did not advance.');
        if (cursor) seen.add(cursor);
      } while (cursor);
      setItems(shifts);
    } catch (failure) {
      if (g !== generation.current) return;
      if (authorityLost(failure)) setItems([]);
      setError(authorityLost(failure) ? 'Schedule access denied or revoked. Protected shifts have been cleared.' : 'Schedule temporarily unavailable. Your last successful schedule may be stale. Retry to load the complete schedule.');
    } finally { if (g === generation.current) setLoading(false); }
  }, []);
  useEffect(() => {
    const initial = window.setTimeout(() => { void refresh(); }, 0), epoch = generation;
    const focus = () => { void refresh(); };
    const timer = window.setInterval(focus, 30_000);
    window.addEventListener('focus', focus);
    return () => { epoch.current++; clearTimeout(initial); clearInterval(timer); window.removeEventListener('focus', focus); };
  }, [refresh]);
  return { items, loading, error, refresh };
}

export function ScheduleWeek({ shifts, week, compact = false }: { readonly shifts: readonly PersonalShift[]; readonly week: string; readonly compact?: boolean }) {
  return <div className={`employee-week${compact ? ' employee-week--compact' : ''}`} aria-label="Published weekly schedule">{Array.from({ length: 7 }, (_, day) => {
    const date = moveDate(week, day), daily = shiftsOnDate(shifts, date);
    return <section className="employee-day" key={date} aria-label={calendarLabel(date, true)}>
      <h3><time dateTime={date}>{calendarLabel(date, true)}</time></h3>
      {daily.length === 0 ? <p className="employee-day__off">No published shift</p> : daily.map(shift => <details className={`employee-shift employee-location--${locationColor(shift.location_id)}`} key={shift.id}>
        <summary><strong>{shift.location_label}</strong><span>{shiftTime(shift)}</span>{localDate(shift.starts_at, shift.timezone) < date && <span>Continues from {calendarLabel(localDate(shift.starts_at, shift.timezone))}</span>}<small>Published shift</small></summary>
        <dl><div><dt>Timezone</dt><dd>{shift.timezone}</dd></div><div><dt>Assignment revision</dt><dd>{shift.version}</dd></div><div><dt>Responsibilities</dt><dd>{shift.responsibilities.join(', ') || 'None specified'}</dd></div></dl>
        <p className="field-note">Published schedule context. Changes retain their source history; this is not attendance verification.</p>
      </details>)}
    </section>;
  })}</div>;
}

export function ComingSoonRequests() {
  return <section className="module-card employee-requests" aria-labelledby="employee-requests-heading"><div className="section-heading-row"><h2 id="employee-requests-heading">Leave & coverage requests</h2><span className="status-pill">Coming soon</span></div>
    <p>Employee vacation and partial-day coverage requests will be available here after request and approval support is added. These controls cannot submit or save a request.</p>
    <div className="module-grid module-grid--two"><fieldset disabled><legend>Vacation request · Coming soon</legend><label className="form-field">Starting date<input type="date" /></label><label className="form-field">Number of days<input type="number" min="1" /></label><button className="module-button" disabled>Request time off</button></fieldset>
      <fieldset disabled><legend>Partial-day coverage · Coming soon</legend><label className="form-field">Date<input type="date" /></label><div className="segmented-fields"><label className="form-field">Start time<input type="time" /></label><label className="form-field">End time<input type="time" /></label></div><button className="module-button" disabled>Request coverage</button></fieldset></div>
  </section>;
}

export function EmployeeSchedule({ timezone, now, preferredLocationId }: { readonly timezone: string; readonly now: string; readonly preferredLocationId: string }) {
  const schedule = usePersonalSchedule();
  const [coverageCursor, setCoverageCursor] = useState('');
  const coverage = useAuthorizedRead<PageResult>(`/api/v1/me/coverage-grants?limit=100${coverageCursor ? `&cursor=${encodeURIComponent(coverageCursor)}` : ''}`);
  const calendarTimezone = schedule.items.find(item => item.location_id === preferredLocationId)?.timezone ?? timezone;
  const currentWeek = monday(localDate(now, calendarTimezone));
  const [offset, setOffset] = useState(0), [view, setView] = useState<'auto' | 'week' | 'agenda'>('auto');
  const week = moveDate(currentWeek, offset);
  const days = Array.from({ length: 7 }, (_, index) => ({ date: moveDate(week, index), segments: daySegments(schedule.items, moveDate(week, index)) }));
  const firstHour = Math.min(6, ...days.flatMap(day => day.segments.map(segment => Math.floor(segment.start / 60))));
  const lastHour = Math.max(22, ...days.flatMap(day => day.segments.map(segment => Math.ceil(segment.end / 60))));
  return <div className="employee-workspace module-stack"><header className="employee-page-heading"><h1>My Schedule</h1><p>Your published shifts across locations. Each shift shows its location timezone.</p></header>
    <div className="employee-calendar-toolbar"><div className="button-cluster"><button className="module-button module-button--secondary" aria-label="Previous week" onClick={() => setOffset(value => value - 7)}>←</button><strong aria-live="polite">{calendarLabel(week)} – {calendarLabel(moveDate(week, 6))}, {week.slice(0, 4)}</strong><button className="module-button module-button--secondary" aria-label="Next week" onClick={() => setOffset(value => value + 7)}>→</button><button className="module-button module-button--secondary" onClick={() => setOffset(0)}>Today</button></div>
      <div className="button-cluster" role="group" aria-label="Schedule presentation"><button className="module-button module-button--secondary" aria-pressed={view === 'week'} onClick={() => setView('week')}>Week</button><button className="module-button module-button--secondary" aria-pressed={view === 'agenda'} onClick={() => setView('agenda')}>Agenda</button><button className="module-button module-button--secondary" disabled={schedule.loading} onClick={() => void schedule.refresh()}>Refresh schedule</button></div></div>
    {schedule.loading && <p role="status">Loading published schedule…</p>}{schedule.error && <p role="alert">{schedule.error}</p>}
    <div className={`employee-calendar employee-calendar--${view}`} aria-busy={schedule.loading}><div className="employee-calendar-agenda"><ScheduleWeek shifts={schedule.items} week={week} /></div>
      <div className="employee-calendar-scroll" tabIndex={0} role="region" aria-label="Scrollable weekly calendar"><div className="employee-time-calendar"><div className="employee-time-axis"><span>Local time</span>{Array.from({ length: lastHour - firstHour }, (_, index) => index + firstHour).map(hour => <small key={hour} style={{ top: `${44 + (hour - firstHour) * 40}px` }}>{hour === 0 ? '12 AM' : hour < 12 ? `${hour} AM` : hour === 12 ? '12 PM' : `${hour - 12} PM`}</small>)}</div>{days.map(({ date, segments }) => {
        return <section className="employee-time-day" key={date}><h3>{calendarLabel(date, true)}</h3><div className="employee-time-track" style={{ height: `${(lastHour - firstHour) * 40}px` }}>{segments.map(({ shift, start, end, lane, lanes }) => <details key={shift.id} className={`employee-shift employee-location--${locationColor(shift.location_id)}`} style={{ top: `${(start / 60 - firstHour) * 40}px`, minHeight: `${Math.max(44, (end - start) / 60 * 40 - 4)}px`, left: `calc(${lane / lanes * 100}% + 2px)`, width: `calc(${100 / lanes}% - 4px)` }}><summary><strong>{shift.location_label}</strong><span>{shiftTime(shift)}</span><small>Published</small></summary><p>{shift.timezone} · Revision {shift.version}</p><p>{shift.responsibilities.join(', ')}</p></details>)}</div></section>;
      })}</div></div></div>
    <div className="employee-location-legend">{[...new Map(schedule.items.filter(item => item.state === 'published').map(item => [item.location_id, item])).values()].map(item => <span key={item.location_id} className={`employee-location--${locationColor(item.location_id)}`}>{item.location_label} · {item.timezone}</span>)}</div>
    <details className="module-card"><summary>Publication and change history</summary><p>Superseded and revoked assignments remain historical context and do not authorize work.</p>{schedule.items.filter(item => item.state !== 'published').map(item => <p key={item.id}>{item.location_label} · {shiftTime(item)} · {item.state} · revision {item.version}</p>)}</details>
    <details className="module-card"><summary>My temporary coverage</summary>{coverage.error && <p role="alert">{coverage.error}</p>}{coverage.data?.items?.map(item => <p key={String(item.id)}>{String(item.location_label ?? 'Authorized location')} · {String(item.starts_at)} – {String(item.ends_at)} · {String(item.status)}</p>)}{coverage.data?.items?.length === 0 && <p>No temporary coverage records.</p>}<div className="button-cluster"><button className="module-button module-button--secondary" disabled={coverage.loading} onClick={() => void coverage.refresh()}>Refresh coverage context</button>{coverageCursor && <button className="module-button module-button--secondary" onClick={() => setCoverageCursor('')}>First coverage records</button>}{coverage.data?.next_cursor && <button className="module-button module-button--secondary" onClick={() => setCoverageCursor(coverage.data?.next_cursor ?? '')}>Next coverage records</button>}</div></details>
    <ComingSoonRequests />
  </div>;
}
