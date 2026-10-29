'use client';
import { OutlineIcon } from '@bm/ui';
import { useState } from 'react';
import { useAuthorizedRead } from './use-authorized-read';
import { usePersonalSchedule } from './employee-schedule';
import { dashboardModules, summaryLabels, type Dashboard } from './dashboard-model';
import { displayMoney, type ApiRecord, type PageResult } from './module-client-utils';
import { calendarLabel, localDate, monday, moveDate, shiftsOnDate, shiftTime, locationColor } from '../lib/employee-presentation';
import { DashboardClient } from './dashboard-client';

function Tasks({ locationId, date }: { readonly locationId: string; readonly date: string }) {
  const read = useAuthorizedRead<Dashboard>(`/api/v1/locations/${locationId}/dashboard?business_date=${date}`);
  return <section className="module-card"><div className="section-heading-row"><h2>My tasks</h2><button className="module-button module-button--secondary" disabled={read.loading} onClick={() => void read.refresh()}>Refresh tasks</button></div>
    {read.loading && <p role="status">Checking operational sources…</p>}{read.error && <p role="alert">{read.error}</p>}
    {read.data && <><p className="field-note">{read.data.name} · Business date {read.data.business_date}</p>{dashboardModules(read.data).filter(({ key }) => !['disabled', 'not_applicable'].includes(read.data?.[key].state ?? '')).map(({ key, label, module }) => <a className="employee-task" href={`/operations?location=${locationId}&date=${date}&module=${module}`} key={key}><span><strong>{label}</strong><small>{summaryLabels[read.data?.[key].state ?? 'unavailable']}</small></span><span aria-hidden="true">→</span></a>)}<p className="field-note">Source receipt, review and PNC reconciliation have separate states.</p></>}
  </section>;
}

export function PrivateAmount({ amount, restricted = false }: { readonly amount: unknown; readonly restricted?: boolean }) {
  return restricted ? <span className="employee-private"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg><span>Private</span></span> : <span className="employee-money">{displayMoney(amount)}</span>;
}

function HomeWeek({ shifts, week }: { readonly shifts: ReturnType<typeof usePersonalSchedule>['items']; readonly week: string }) {
  const days = Array.from({ length: 7 }, (_, index) => { const date = moveDate(week, index); return { date, shifts: shiftsOnDate(shifts, date) }; });
  if (!days.some(day => day.shifts.length > 0)) return <p className="field-note">No published shifts this week.</p>;
  return <div className="employee-home-week" aria-label="Published weekly summary">{days.map(day => {
    const first = day.shifts[0];
    return <section key={day.date} className={first ? '' : 'employee-home-week__off'}>
      <h3><time dateTime={day.date}>{calendarLabel(day.date, true)}</time></h3>
      {first ? <><a className={`employee-home-week__shift employee-location--${locationColor(first.location_id)}`} href="/schedule" aria-label={`${first.location_label}, ${shiftTime(first)}, ${first.timezone}`} title={`${first.location_label} · ${shiftTime(first)} · ${first.timezone}`}><strong>{first.location_label}</strong><span>{new Intl.DateTimeFormat('en-US', { timeZone: first.timezone, hour: 'numeric', minute: '2-digit' }).formatRange(new Date(first.starts_at), new Date(first.ends_at))}</span></a>{day.shifts.length > 1 && <a href="/schedule" className="employee-home-week__more">+{day.shifts.length - 1} more</a>}</> : <p>Off</p>}
    </section>;
  })}</div>;
}
export function EmployeeHome({ name, now, timezone, locationId, businessDate, canViewOperations, canCreate, canPos }: {
  readonly name: string; readonly now: string; readonly timezone: string; readonly locationId: string;
  readonly businessDate: string; readonly canViewOperations: boolean; readonly canCreate: boolean; readonly canPos: boolean;
}) {
  const schedule = usePersonalSchedule();
  const entries = useAuthorizedRead<PageResult>('/api/v1/me/entries?status=all&type=all&limit=5');
  const [date] = useState(localDate(now, timezone));
  const shifts = schedule.items.filter(item => item.state === 'published' && localDate(item.starts_at, item.timezone) <= localDate(now, item.timezone) && localDate(new Date(Date.parse(item.ends_at) - 1), item.timezone) >= localDate(now, item.timezone));
  const orderedShifts = shifts.toSorted((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
  const featuredShift = orderedShifts.find(shift => Date.parse(shift.starts_at) <= Date.parse(now) && Date.parse(now) < Date.parse(shift.ends_at))
    ?? orderedShifts.find(shift => Date.parse(shift.starts_at) > Date.parse(now)) ?? orderedShifts.at(-1);
  const base = `/operations?location=${locationId}&date=${businessDate}`;
  return <div className="employee-workspace module-stack">
    <header className="employee-page-heading"><h1>Welcome back, {name.trim().split(/\s+/u)[0] || name}</h1><p>Everything you need for your day.</p></header>
    {!locationId && <p className="field-note">No active locations are available.</p>}
    <section className="module-card employee-today"><div className="section-heading-row"><h2>Today’s published shifts</h2><a className="text-link" href="/schedule">View schedule →</a></div>
      {schedule.loading && <p role="status">Loading your shifts…</p>}{schedule.error && <p role="alert">{schedule.error}</p>}
      {!schedule.loading && !schedule.error && shifts.length === 0 && <p>No published shift for today. Your personal schedule, entries, hours and pay remain available.</p>}
      {featuredShift && <article><h3>{featuredShift.location_label} · {shiftTime(featuredShift)}</h3><p>{featuredShift.timezone} <span className="status-pill status-pill--ok">Published shift</span></p></article>}
      {shifts.length > 1 && <a className="text-link employee-today__more" href="/schedule">{shifts.length - 1} more {shifts.length === 2 ? 'shift' : 'shifts'} today →</a>}
    </section>
    <div className="employee-quick-actions" aria-label="Quick actions">{canCreate && <><a href={`${base}&module=cash#cash-entry`}><OutlineIcon name="operations" /><span>Record cash</span><span aria-hidden="true">→</span></a><a href={`${base}&module=cash#new-payout`}><OutlineIcon name="account" /><span>New payout</span><span aria-hidden="true">→</span></a></>}{locationId ? <a href={`${base}&module=pos#upload-pos`} aria-describedby={!canPos ? 'pos-upload-availability' : undefined}><OutlineIcon name="pos" /><span>Upload POS</span><span aria-hidden="true">→</span></a> : <span className="employee-action-unavailable"><OutlineIcon name="pos" /><span>Upload POS</span><small>Select a location</small></span>}</div>
    {!canPos && locationId && <span id="pos-upload-availability" className="visually-hidden">Opens the upload screen with current access availability.</span>}
    <section className="module-card employee-week-preview"><div className="section-heading-row"><h2>This week</h2><a className="text-link" href="/schedule">View full schedule →</a></div>{schedule.loading && <p role="status">Loading weekly summary…</p>}{!schedule.loading && !schedule.error && <HomeWeek shifts={schedule.items} week={monday(date)} />}</section>
    <div className="employee-home-bottom">{locationId && canViewOperations && <Tasks locationId={locationId} date={businessDate} />}
      <section className="module-card"><div className="section-heading-row"><h2>Recent entries</h2><a className="text-link" href="/my-entries">View all →</a></div>{entries.loading && <p role="status">Loading recent entries…</p>}{entries.error && <p role="alert">{entries.error}</p>}
        {entries.data?.items?.map((entry: ApiRecord) => <a className="employee-task" key={String(entry.id)} href="/my-entries"><span><strong>{entry.entry_type === 'safe_drop' ? 'Safe Drop' : 'Payout'}</strong><small>{String((entry.location as ApiRecord)?.name ?? '')} · {String(entry.business_date ?? '')} · {String(entry.status ?? '')}</small></span><PrivateAmount amount={entry.amount} restricted={!entry.amount} /></a>)}{entries.data?.items?.length === 0 && <p>No retained entries yet.</p>}
      </section><section className="module-card employee-personal-links"><h2>Hours & pay</h2><p>Review your recorded work, pay periods and private advance requests.</p><a className="button-link button-link--secondary" href="/workforce">My Hours →</a><a className="button-link button-link--secondary" href="/pay">My Pay →</a></section>
    </div>
    {locationId && canViewOperations && <details className="module-card"><summary>Operational source details</summary><DashboardClient key={locationId} selection={locationId} initialDate={businessDate} employee /></details>}
  </div>;
}
