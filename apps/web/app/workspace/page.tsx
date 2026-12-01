import { BusinessShell } from '../business-shell';
import { EmployeeSchedule } from '../employee-schedule';
import { PersonalHours } from '../workforce/personal-hours';
import { PayClient } from '../pay/pay-client';
import { calendarDate } from '../../lib/calendar-date';

export default async function Workspace({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string; readonly view?: string; readonly date?: string }> }) {
  const query = await searchParams;
  // Post-#240 audit CP28: a schedule notice opens the published week (date=YYYY-MM-DD).
  // Post-#252 audit CP29: an impossible date (2026-13-01) falls back to this week instead of failing the page.
  const date = calendarDate(query.date);
  const view = ['schedule', 'hours', 'pay'].includes(query.view ?? '') ? query.view : 'schedule';
  return <BusinessShell active="my_entries" searchParams={searchParams}>{state => <div className="module-stack">
    <header className="employee-page-heading"><h1>My workspace</h1><p>Your personal work and private pay. Team management remains in Team.</p></header>
    <nav className="daily-navigation" aria-label="My Workspace">{['schedule', 'hours', 'pay'].map(tab => <a key={tab} className="module-button module-button--secondary" aria-current={view === tab ? 'page' : undefined} href={`/workspace?location=${encodeURIComponent(state.selection.value)}&view=${tab}`}>My {tab}</a>)}<a href="/my-entries" className="module-button module-button--secondary">My entries</a><a href="/notifications" className="module-button module-button--secondary">Notifications</a><a href="/account/security" className="module-button module-button--secondary">Account security</a></nav>
    {view === 'schedule' && <EmployeeSchedule key={date} timezone="America/New_York" now={new Date().toISOString()} preferredLocationId={state.selection.value} initialDate={date} />}
    {view === 'hours' && <PersonalHours key={`${state.current.session.user.id}:${state.current.policy.tenantId}`} />}
    {view === 'pay' && <PayClient key={`${state.current.session.user.id}:${state.current.policy.tenantId}`} locationId="" locationName="Personal pay" role={state.role} personalOnly />}
  </div>}</BusinessShell>;
}
