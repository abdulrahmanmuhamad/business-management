'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, type PageResult } from './module-client-utils';
import { authorityLost, useAuthorizedRead } from './use-authorized-read';
import { useRefreshSignal } from './refresh-signal';
import { calendarBoundaries, calendarTimeLabel, calendarLabel, daySegments, localDate, locationColor, monday, moveDate, shiftsOnDate, shiftTime, type PersonalShift } from '../lib/employee-presentation';
import './my-schedule.css';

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
    const tick = () => { if (document.visibilityState === 'visible') focus(); }; // not while the page is off screen
    const timer = window.setInterval(tick, 30_000);
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', tick);
    return () => { epoch.current++; clearTimeout(initial); clearInterval(timer); window.removeEventListener('focus', focus); document.removeEventListener('visibilitychange', tick); };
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
        <dl><div><dt>Timezone</dt><dd>{shift.timezone}</dd></div><div><dt>Your work</dt><dd>{['Operations', ...(shift.responsibilities.includes('pos_report') ? ['POS report'] : []), ...(shift.responsibilities.includes('pnc_report') ? ['PNC report'] : [])].join(' · ')}</dd></div></dl>
        <p className="field-note">Published schedule context. Changes retain their source history; this is not attendance verification.</p>
      </details>)}
    </section>;
  })}</div>;
}

/** initialDate: a day of the week to open at (a schedule notice opens the published week, post-#240 audit CP28). */
export function EmployeeSchedule({ timezone, now, preferredLocationId, initialDate = '' }: { readonly timezone: string; readonly now: string; readonly preferredLocationId: string; readonly initialDate?: string }) {
  const schedule = usePersonalSchedule();
  const [coverageCursor, setCoverageCursor] = useState('');
  const coverage = useAuthorizedRead<PageResult>(`/api/v1/me/coverage-grants?limit=100${coverageCursor ? `&cursor=${encodeURIComponent(coverageCursor)}` : ''}`);
  const calendarTimezone = schedule.items.find(item => item.location_id === preferredLocationId)?.timezone ?? timezone;
  // Post-#240 audit CP23: "now" is the browser's clock, read again on every refresh signal (coming back to the tab,
  // every 30 s), so a page left open from Sunday into Monday moves on. A week picked with the arrows stays picked;
  // Today goes back to following the current week.
  const signal = useRefreshSignal();
  const clock = signal.at > 0 ? new Date(signal.at).toISOString() : now;
  const currentWeek = monday(localDate(clock, calendarTimezone));
  const [picked, setPicked] = useState<string | null>(/^\d{4}-\d{2}-\d{2}$/u.test(initialDate) ? monday(initialDate) : null), [view, setView] = useState<'auto' | 'week' | 'agenda'>('auto');
  const week = picked ?? currentWeek;
  // Owner, 18 Dec 2026 (canvas): Agenda on a phone, Week on a wider screen, until the person picks one.
  useEffect(() => { if (view !== 'auto') return; const first = window.setTimeout(() => setView(window.matchMedia('(max-width: 47.99rem)').matches ? 'agenda' : 'week'), 0); return () => window.clearTimeout(first); }, [view]);
  const days = Array.from({ length: 7 }, (_, index) => ({ date: moveDate(week, index), segments: daySegments(schedule.items, moveDate(week, index)) }));
  const boundaries = calendarBoundaries(days);
  const todayLocal = localDate(clock, calendarTimezone);
  const todays = shiftsOnDate(schedule.items, todayLocal);
  const [firstToday, secondToday] = todays;
  const next = schedule.items.filter(item => item.state === 'published' && item.starts_at > clock).sort((a, b) => a.starts_at.localeCompare(b.starts_at))[0];
  const clockText = (value: string, zone: string) => new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(new Date(value));
  const span = (shift: PersonalShift) => `${clockText(shift.starts_at, shift.timezone)} – ${clockText(shift.ends_at, shift.timezone)}`;
  const minutes = todays.reduce((total, shift) => total + Math.round((Date.parse(shift.ends_at) - Date.parse(shift.starts_at)) / 60_000), 0);
  const covering = (coverage.data?.items ?? []).filter(item => ['scheduled', 'active'].includes(String(item.status ?? '')));
  const changes = schedule.items.filter(item => item.state !== 'published').slice(0, 3);
  return <div className="employee-workspace module-stack my-sched"><header className="employee-page-heading my-sched__head"><h1>My schedule</h1><p>Your published shifts. Times are each location&apos;s time.</p></header>
    <div className="employee-calendar-toolbar my-sched__toolbar">
      <div className="my-sched__segment" role="group" aria-label="Schedule presentation"><button type="button" aria-pressed={view !== 'week'} onClick={() => setView('agenda')}>Agenda</button><button type="button" aria-pressed={view === 'week'} onClick={() => setView('week')}>Week</button></div>
      <div className="my-sched__nav"><button type="button" className="my-sched__square" aria-label="Previous week" onClick={() => setPicked(moveDate(week, -7))}>‹</button><strong aria-live="polite">{calendarLabel(week)} – {calendarLabel(moveDate(week, 6))}, {week.slice(0, 4)}</strong><button type="button" className="my-sched__square" aria-label="Next week" onClick={() => setPicked(moveDate(week, 7))}>›</button><button type="button" className="my-sched__chip" onClick={() => setPicked(null)}>Today</button><button type="button" className="my-sched__chip" disabled={schedule.loading} onClick={() => void schedule.refresh()}>Refresh schedule</button></div>
    </div>
    <div className="my-sched__top">
      <section className="my-sched__today" aria-label="Today">
        <span className="my-sched__eyebrow">TODAY · {calendarLabel(todayLocal, true).toUpperCase()}</span>
        {todays.length > 0 ? <>
          <strong className="my-sched__big">{todays.map(span).join(' and ')}</strong>
          <span>{firstToday && secondToday ? `Your shift has ${todays.length} parts today. Clock out at ${clockText(firstToday.ends_at, firstToday.timezone)} and back in at ${clockText(secondToday.starts_at, secondToday.timezone)}. ` : ''}{firstToday?.location_label} · {Math.floor(minutes / 60)}h{minutes % 60 ? ` ${minutes % 60}m` : ''}</span>
        </> : <>
          <strong className="my-sched__big">No shift today</strong>
          <span>{next ? `Next: ${calendarLabel(localDate(next.starts_at, next.timezone), true)} · ${span(next)} · ${next.location_label}` : 'No upcoming published shifts.'}</span>
        </>}
        <a className="my-sched__hours" href={`/workforce${preferredLocationId ? `?location=${preferredLocationId}` : ''}`}>Open my hours</a>
      </section>
      <section className="my-sched__side" aria-label="Covering and changes">
        <h2>Covering at other times</h2>
        {covering.length === 0 ? <p className="my-sched__muted">No extra help or covering coming up.</p> : covering.map(item => <div key={String(item.id)} className="my-sched__row"><span>{calendarLabel(localDate(String(item.starts_at), calendarTimezone), true)} · {clockText(String(item.starts_at), calendarTimezone)} – {clockText(String(item.ends_at), calendarTimezone)}</span><span className="my-sched__muted">{String(item.location_label ?? 'Extra help')}</span></div>)}
        <h2>Recent changes</h2>
        {changes.length === 0 ? <p className="my-sched__muted">No changes to your shifts.</p> : changes.map(item => <p key={item.id} className="my-sched__muted">{calendarLabel(localDate(item.starts_at, item.timezone), true)} · {span(item)} · {item.state === 'superseded' ? 'changed' : 'removed'}</p>)}
      </section>
    </div>
    {schedule.loading && <p role="status">Loading published schedule…</p>}{schedule.error && <p role="alert">{schedule.error}</p>}
    <div className={`employee-calendar employee-calendar--${view}`} aria-busy={schedule.loading}><div className="employee-calendar-agenda"><ScheduleWeek shifts={schedule.items} week={week} /></div>
      <div className="employee-calendar-week"><p className="field-note" id="calendar-scale">Local time boundaries align across the week. Rows expand for readable shift details; card height is not a duration scale. Adjacent shifts share a boundary; overlapping shifts appear side by side.</p>
      <div className="employee-calendar-scroll" tabIndex={0} role="region" aria-label="Scrollable weekly calendar" aria-describedby="calendar-scale"><div className="employee-time-calendar" style={{ gridTemplateRows: `auto repeat(${boundaries.length - 1}, minmax(2.5rem, auto))`, gridTemplateColumns: `5.5rem ${days.map(day => `minmax(${Math.max(1, ...day.segments.map(segment => segment.lanes)) * 9}rem, 1fr)`).join(' ')}` }}>
        <div className="employee-time-axis" style={{ gridRow: `1 / ${boundaries.length + 1}` }}><span>Local time</span>{boundaries.slice(0, -1).map((minute, index) => <small key={minute} style={{ gridRow: index + 2 }}>{calendarTimeLabel(minute)}</small>)}</div>{days.map(({ date, segments }) => {
        return <section className="employee-time-day" key={date} aria-label={calendarLabel(date, true)} style={{ gridRow: `1 / ${boundaries.length + 1}` }}><h3>{calendarLabel(date, true)}</h3><div className="employee-time-track" style={{ gridRow: `2 / ${boundaries.length + 1}`, gridTemplateColumns: `repeat(${Math.max(1, ...segments.map(segment => segment.lanes))}, minmax(0, 1fr))` }}>{segments.map(({ shift, start, end, lane, repeated }) => <CalendarShift key={shift.id} shift={shift} repeated={repeated} row={`${boundaries.indexOf(start) + 1} / ${boundaries.indexOf(end) + 1}`} lane={lane} />)}</div></section>;
      })}</div></div></div></div>
    <div className="employee-location-legend">{[...new Map(schedule.items.filter(item => item.state === 'published').map(item => [item.location_id, item])).values()].map(item => <span key={item.location_id} className={`employee-location--${locationColor(item.location_id)}`}>{item.location_label} · {item.timezone}</span>)}</div>
    <details className="module-card my-sched__details"><summary>Publication and change history</summary><p>Superseded and revoked assignments remain historical context and do not authorize work.</p>{schedule.items.filter(item => item.state !== 'published').map(item => <p key={item.id}>{item.location_label} · {shiftTime(item)} · {item.state} · revision {item.version}</p>)}</details>
    <details className="module-card my-sched__details"><summary>My temporary coverage</summary>{coverage.error && <p role="alert">{coverage.error}</p>}{coverage.data?.items?.map(item => <p key={String(item.id)}>{String(item.location_label ?? 'Authorized location')} · {String(item.starts_at)} – {String(item.ends_at)} · {String(item.status)}</p>)}{coverage.data?.items?.length === 0 && <p>No temporary coverage records.</p>}<div className="button-cluster"><button className="module-button module-button--secondary" disabled={coverage.loading} onClick={() => void coverage.refresh()}>Refresh coverage context</button>{coverageCursor && <button className="module-button module-button--secondary" onClick={() => setCoverageCursor('')}>First coverage records</button>}{coverage.data?.next_cursor && <button className="module-button module-button--secondary" onClick={() => setCoverageCursor(coverage.data?.next_cursor ?? '')}>Next coverage records</button>}</div></details>
  </div>;
}

function CalendarShift({ shift, row, lane, repeated }: { readonly shift: PersonalShift; readonly row: string; readonly lane: number; readonly repeated: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  return <article className={`employee-shift employee-calendar-shift employee-location--${locationColor(shift.location_id)}`} data-shift-id={shift.id} style={{ gridRow: row, gridColumn: lane + 1 }}>
    <strong className="employee-calendar-shift__location">{shift.location_label}</strong><span className="employee-calendar-shift__time">{shiftTime(shift)}</span>
    {repeated && <small>Repeated clock hour · see exact times</small>}
    <button type="button" className="employee-calendar-shift__details" aria-label={`Details: ${shift.location_label}, ${shiftTime(shift)}`} onClick={() => dialog.current?.showModal()}>Details</button>
    <dialog ref={dialog} className="employee-shift-dialog" aria-label="Published shift details"><h2>{shift.location_label}</h2><p>{shiftTime(shift)}</p><dl><div><dt>Timezone</dt><dd>{shift.timezone}</dd></div><div><dt>Your work</dt><dd>{['Operations', ...(shift.responsibilities.includes('pos_report') ? ['POS report'] : []), ...(shift.responsibilities.includes('pnc_report') ? ['PNC report'] : [])].join(' · ')}</dd></div></dl><p>Check My hours for the time you worked.</p><form method="dialog"><button className="module-button" autoFocus>Close details</button></form></dialog>
  </article>;
}
