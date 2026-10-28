'use client';
import { OutlineIcon } from '@bm/ui';
import { useState } from 'react';
import { useAuthorizedRead } from './use-authorized-read';
import { ScheduleWeek, usePersonalSchedule } from './employee-schedule';
import { dashboardModules, summaryLabels, type Dashboard } from './dashboard-model';
import { displayMoney, type ApiRecord, type PageResult } from './module-client-utils';
import { localDate, monday, shiftTime } from '../lib/employee-presentation';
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

export function EmployeeHome({ name, now, timezone, locationId, businessDate, canViewOperations, canCreate, canPos }: {
  readonly name: string; readonly now: string; readonly timezone: string; readonly locationId: string;
  readonly businessDate: string; readonly canViewOperations: boolean; readonly canCreate: boolean; readonly canPos: boolean;
}) {
  const schedule = usePersonalSchedule();
  const entries = useAuthorizedRead<PageResult>('/api/v1/me/entries?status=all&type=all&limit=5');
  const [date] = useState(localDate(now, timezone));
  const shifts = schedule.items.filter(item => item.state === 'published' && localDate(item.starts_at, item.timezone) <= localDate(now, item.timezone) && localDate(new Date(Date.parse(item.ends_at) - 1), item.timezone) >= localDate(now, item.timezone));
  const base = `/operations?location=${locationId}&date=${businessDate}`;
  return <div className="employee-workspace module-stack">
    <header className="employee-page-heading"><h1>Welcome back, {name.trim().split(/\s+/u)[0] || name}</h1><p>Everything you need for your day.</p></header>
    {!locationId && <p className="field-note">No active locations are available.</p>}
    <section className="module-card employee-today"><div className="section-heading-row"><h2>Today’s published shifts</h2><a className="text-link" href="/schedule">View schedule →</a></div>
      {schedule.loading && <p role="status">Loading your shifts…</p>}{schedule.error && <p role="alert">{schedule.error}</p>}
      {!schedule.loading && !schedule.error && shifts.length === 0 && <p>No published shift for today. Your personal schedule, entries, hours and pay remain available.</p>}
      {shifts.map(shift => <article key={shift.id}><h3>{shift.location_label} · {shiftTime(shift)}</h3><p>{shift.timezone} <span className="status-pill status-pill--ok">Published shift</span></p></article>)}
    </section>
    <div className="employee-quick-actions" aria-label="Quick actions">{canCreate && <><a href={`${base}&module=cash#cash-entry`}><OutlineIcon name="operations" /><span>Record cash</span><span aria-hidden="true">→</span></a><a href={`${base}&module=cash#new-payout`}><OutlineIcon name="pay" /><span>New payout</span><span aria-hidden="true">→</span></a></>}{canPos && <a href={`${base}&module=pos`}><OutlineIcon name="pos" /><span>Upload POS</span><span aria-hidden="true">→</span></a>}{!canPos && <a className="employee-quick-actions__secondary" href={`${base}&module=pos`}><OutlineIcon name="pos" /><span>POS reports & availability</span><span aria-hidden="true">→</span></a>}</div>
    <section className="module-card"><div className="section-heading-row"><h2>This week</h2><a className="text-link" href="/schedule">View full schedule →</a></div><ScheduleWeek shifts={schedule.items} week={monday(date)} compact /></section>
    <div className="employee-home-bottom">{locationId && canViewOperations && <Tasks locationId={locationId} date={businessDate} />}
      <section className="module-card"><div className="section-heading-row"><h2>Recent entries</h2><a className="text-link" href="/my-entries">View all →</a></div>{entries.loading && <p role="status">Loading recent entries…</p>}{entries.error && <p role="alert">{entries.error}</p>}
        {entries.data?.items?.map((entry: ApiRecord) => <a className="employee-task" key={String(entry.id)} href="/my-entries"><span><strong>{entry.entry_type === 'safe_drop' ? 'Safe Drop' : 'Payout'}</strong><small>{String((entry.location as ApiRecord)?.name ?? '')} · {String(entry.business_date ?? '')} · {String(entry.status ?? '')}</small></span><PrivateAmount amount={entry.amount} restricted={!entry.amount} /></a>)}{entries.data?.items?.length === 0 && <p>No retained entries yet.</p>}
      </section><section className="module-card employee-personal-links"><h2>Hours & pay</h2><p>Review your recorded work, pay periods and private advance requests.</p><a className="button-link button-link--secondary" href="/workforce">My Hours →</a><a className="button-link button-link--secondary" href="/pay">My Pay →</a></section>
    </div>
    {locationId && canViewOperations && <details className="module-card"><summary>Operational source details</summary><DashboardClient key={locationId} selection={locationId} initialDate={businessDate} employee /></details>}
  </div>;
}
