'use client';
import { useCashLabels } from './cash-labels';
import { OutlineIcon } from '@bm/ui';
import { useCallback, useState } from 'react';
import { useAuthorizedRead } from './use-authorized-read';
import { useLiveNow } from './refresh-signal';
import { ClockReminder } from './workforce/clock-reminder';
import { usePersonalSchedule } from './employee-schedule';
import { MyWorkCard } from './my-work';
import type { MyWork } from '@bm/database';
import { displayMoney, type ApiRecord, type PageResult } from './module-client-utils';
import { calendarLabel, localDate, monday, moveDate, shiftsOnDate, shiftTime, locationColor } from '../lib/employee-presentation';
import { MessagesHomeCard } from './messages/entry';


function MyPay() {
  // Pay redesign (owner, 14 Nov 2026): this pay period at each place, from hours × rate.
  const read = useAuthorizedRead<{ readonly items?: readonly { readonly current: { readonly is_period: boolean; readonly earned_minor: string; readonly paid_minor: string; readonly due_minor: string; readonly period_end: string } }[] }>('/api/v1/me/pay-periods', undefined, { refreshOnSave: true });
  const rows = (read.data?.items ?? []).map(item => item.current).filter(item => item.is_period);
  const money = (key: 'earned_minor' | 'paid_minor' | 'due_minor') => displayMoney({ currency: 'USD', minor_units: rows.reduce((total, item) => total + BigInt(item[key]), 0n).toString() });
  const next = rows.map(item => item.period_end).sort()[0];
  return <section className="module-card" aria-labelledby="home-pay-heading"><div className="section-heading-row"><h2 id="home-pay-heading">My pay</h2><a className="text-link" href="/pay">Details →</a></div>
    {read.loading && !read.data && <p role="status">Loading your pay…</p>}{read.error && <p role="alert">{read.error}</p>}
    {read.data && (rows.length === 0 ? <p className="field-note">Your pay isn’t set up yet.</p> : <><p className="employee-pay-due"><span>Due this period</span><strong>{money('due_minor')}</strong></p>
      <dl className="metric-list"><div><dt>Earned</dt><dd>{money('earned_minor')}</dd></div><div><dt>Payment recorded</dt><dd>{money('paid_minor')}</dd></div>{next && <div><dt>Next payday</dt><dd>{next}</dd></div>}</dl></>)}
  </section>;
}

export function PrivateAmount({ amount, restricted = false }: { readonly amount: unknown; readonly restricted?: boolean }) {
  return restricted ? <span className="employee-private masked-amount" aria-label="Amount not shown">****</span> : <span className="employee-money">{displayMoney(amount)}</span>;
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
export function EmployeeHome({ now: drawnAt, timezone, locationId, businessDate, canViewOperations, canCreate, showPos: drawnPos, showPnc: drawnPnc }: {
  readonly name: string; readonly now: string; readonly timezone: string; readonly locationId: string;
  readonly businessDate: string; readonly canViewOperations: boolean; readonly canCreate: boolean;
  /** The employee's published shifts carry the report duty, so the upload shortcut is theirs. */
  readonly showPos: boolean; readonly showPnc: boolean;
}) {
  const schedule = usePersonalSchedule();
  const entries = useAuthorizedRead<PageResult>('/api/v1/me/entries?status=all&type=all&limit=5', undefined, { refreshOnSave: true });
  // Audit UXN-03: the current shift, "Shift ended" and this week follow the time now, not the time the page was drawn.
  const now = useLiveNow(drawnAt);
  const date = localDate(now, timezone);
  const shifts = schedule.items.filter(item => item.state === 'published' && localDate(item.starts_at, item.timezone) <= localDate(now, item.timezone) && localDate(new Date(Date.parse(item.ends_at) - 1), item.timezone) >= localDate(now, item.timezone));
  const orderedShifts = shifts.toSorted((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
  const liveShift = orderedShifts.find(shift => Date.parse(shift.starts_at) <= Date.parse(now) && Date.parse(now) < Date.parse(shift.ends_at));
  const featuredShift = liveShift ?? orderedShifts.find(shift => Date.parse(shift.starts_at) > Date.parse(now)) ?? orderedShifts.at(-1);
  const cashLabels = useCashLabels(locationId);
  // The server's today and duties (from My work) replace the ones this page was drawn with (Codex DASH-05).
  const [live, setLive] = useState<{ today: string; pos: boolean; pnc: boolean } | null>(null);
  const onWork = useCallback((work: MyWork) => setLive({ today: work.today, pos: work.duties.pos, pnc: work.duties.pnc }), []);
  const today = live?.today ?? businessDate;
  const showPos = live?.pos ?? drawnPos, showPnc = live?.pnc ?? drawnPnc;
  const base = `/operations?location=${locationId}&date=${today}`;
  const duties = (shift: NonNullable<typeof featuredShift>) => ['Operations', ...(shift.responsibilities.includes('pos_report') ? ['POS report'] : []), ...(shift.responsibilities.includes('pnc_report') ? ['PNC report'] : [])].join(' · ');
  const actions = (canCreate ? 2 : 0) + (locationId && showPos ? 1 : 0) + (locationId && showPnc ? 1 : 0);
  return <div className="employee-workspace module-stack">
    <header className="employee-page-heading"><p className="kicker">Your day, simplified</p><h1>My day</h1><p>Everything you need for your day.</p></header>
    <MessagesHomeCard selection={locationId} />
    <ClockReminder />
    {!locationId && <p className="field-note">No active locations are available.</p>}
    <section className="hero-shift employee-today" aria-labelledby="today-shift-heading"><div className="hero-shift__top"><span className="kicker" id="today-shift-heading">Today’s published shift</span>{featuredShift && <span className="status-pill">{liveShift ? 'Shift in progress' : Date.parse(featuredShift.starts_at) > Date.parse(now) ? 'Starts later today' : 'Shift ended'}</span>}</div>
      {schedule.loading && <p role="status">Loading your shifts…</p>}{schedule.error && <p role="alert">{schedule.error}</p>}
      {!schedule.loading && !schedule.error && shifts.length === 0 && <><h2>No shift today</h2><p>Your schedule, entries, hours and pay are still here.</p></>}
      {featuredShift && <><h2>{featuredShift.location_label}</h2><p><OutlineIcon name="clock" />{new Intl.DateTimeFormat('en-US', { timeZone: featuredShift.timezone, hour: 'numeric', minute: '2-digit' }).formatRange(new Date(featuredShift.starts_at), new Date(featuredShift.ends_at))} · {featuredShift.timezone}</p></>}
      <div className="hero-shift__row"><span>{featuredShift ? `Your duties: ${duties(featuredShift)}` : ''}{shifts.length > 1 && <> · <a className="text-link employee-today__more" href="/schedule">{shifts.length - 1} more {shifts.length === 2 ? 'shift' : 'shifts'} today</a></>}</span><a className="button-link" href="/schedule">{featuredShift ? 'View shift' : 'View schedule'}</a></div>
    </section>
    {actions > 0 && <div className={`employee-quick-actions employee-quick-actions--${actions}`} aria-label="Quick actions">{canCreate && <><a href={`${base}&module=cash#cash-entry`} aria-label="Record cash"><OutlineIcon name="cash" /><span>Record cash<small>{cashLabels.pnc_safe}, {cashLabels.reg_safe} or {cashLabels.liquid_cash}</small></span><span aria-hidden="true">→</span></a><a href={`${base}&module=cash#new-payout`} aria-label="New payout"><OutlineIcon name="vendors" /><span>New payout<small>Record a payment</small></span><span aria-hidden="true">→</span></a></>}
      {locationId && showPos && <a href={`/pos?location=${locationId}&date=${today}`} aria-label="Upload POS"><OutlineIcon name="upload" /><span>Upload POS<small>Today’s report</small></span><span aria-hidden="true">→</span></a>}
      {locationId && showPnc && <a href={`/operations?location=${locationId}&module=pnc`} aria-label="Upload PNC report"><OutlineIcon name="upload" /><span>Upload PNC report<small>Daily closing report</small></span><span aria-hidden="true">→</span></a>}</div>}
    <section className="module-card employee-week-preview"><div className="section-heading-row"><h2>This week</h2><a className="text-link" href="/schedule">Full schedule →</a></div>{schedule.loading && <p role="status">Loading weekly summary…</p>}{!schedule.loading && !schedule.error && <HomeWeek shifts={schedule.items} week={monday(date)} />}</section>
    <div className="employee-home-bottom">{locationId && canViewOperations && <MyWorkCard locationId={locationId} heading="Your next steps" onWork={onWork} />}
      <section className="module-card"><div className="section-heading-row"><h2>Recent entries</h2><a className="text-link" href="/my-entries">View all →</a></div>{entries.loading && !entries.data && <p role="status">Loading recent entries…</p>}{entries.error && <p role="alert">{entries.error}</p>}
        {entries.data?.items?.map((entry: ApiRecord) => <a className="employee-task" key={String(entry.id)} href="/my-entries"><span><strong>{entry.entry_type === 'safe_drop' ? 'Safe Drop' : 'Payout'}</strong><small>{String((entry.location as ApiRecord)?.name ?? '')} · {String(entry.business_date ?? '')} · {String(entry.status ?? '')}</small></span><PrivateAmount amount={entry.amount} restricted={!entry.amount} /></a>)}{entries.data?.items?.length === 0 && <p className="field-note">No entries yet.</p>}
      </section><MyPay /><section className="module-card employee-personal-links"><h2>Hours & pay</h2><p className="field-note">Your recorded work, pay periods and advance requests.</p><a className="button-link button-link--secondary" href="/workforce">My Hours →</a><a className="button-link button-link--secondary" href="/pay">My Pay →</a></section>
    </div>
  </div>;
}
