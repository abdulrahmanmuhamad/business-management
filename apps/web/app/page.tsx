import { createHash } from 'node:crypto';
import { readAuthorizedLocationAbout } from '@bm/database';
import { BusinessShell, type BusinessShellState } from './business-shell';
import { DashboardClient } from './dashboard-client';
import { policyPool } from '../lib/server-context';
import { RoleBadge, WelcomePanel } from '@bm/ui';
import { EmployeeHome } from './employee-home';
import { authorize } from '@bm/domain';
import { loadReportDuty, posCapabilities } from '../lib/pos-capabilities';
import { ManagerOverview } from './manager-overview';
import { OwnerOverview } from './owner-overview';

async function Overview({ state }: { readonly state: BusinessShellState }) {
  const { selection, current, role } = state;
  if (selection.kind === 'none' && role !== 'employee') return <section className="module-hero"><h1>No active location</h1><p>No active locations are available.</p></section>;
  const about = selection.kind === 'location' ? await readAuthorizedLocationAbout(policyPool(), {
    tenantId: current.policy.tenantId as string, actorUserId: current.session.user.id, locationId: selection.location.locationId,
    ...(current.policy.supportGrantId ? { supportGrantId: current.policy.supportGrantId } : {})
  }) : null;
  const initialDate = about?.current_business_date ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  if (role === 'manager') return <ManagerOverview key={selection.value} selection={selection.value} initialDate={initialDate} />;
  if (role === 'primary_owner' || role === 'partner') {
    const readScope = createHash('sha256').update(JSON.stringify([current.session.user.id, current.policy.tenantId, current.session.session.id])).digest('hex');
    const authority = createHash('sha256').update(JSON.stringify(current.policy)).digest('hex');
    return <OwnerOverview key={`${selection.value}:${authority}`} readScope={readScope} selection={selection.value} initialDate={initialDate} locationIds={state.locations.map(location => location.locationId)} />;
  }
  if (role === 'employee') {
    const locationId = selection.kind === 'location' ? selection.location.locationId : '';
    const allowed = (action: 'view' | 'create') => !!locationId && authorize(current.policy, { locationId, feature: 'operations', action, fields: ['operations.*'], mutation: action === 'create' }).allowed;
    const pos = posCapabilities(current.policy, locationId, locationId ? await loadReportDuty(current, locationId) : undefined);
    return <EmployeeHome key={selection.value} name={state.userName} now={new Date().toISOString()} timezone={about?.timezone ?? 'America/New_York'} locationId={locationId} businessDate={initialDate} canViewOperations={allowed('view')} canCreate={allowed('create')} canPos={pos.canUploadEvidence && (pos.canSubmitResponsible || pos.canOverrideReport)} />;
  }
  return <><WelcomePanel eyebrow={state.selectedLabel} title={`Welcome back, ${state.userName.trim().split(/\s+/u)[0] ?? state.userName}`} description="Review operational priorities across your authorized locations."><RoleBadge>{state.roleLabel}</RoleBadge><a className="button-link button-link--secondary" href="/account/security">Manage account security</a></WelcomePanel>
    <DashboardClient key={selection.value} selection={selection.value} initialDate={initialDate} employee={false} />
    <section className="section-card"><div className="section-card__heading"><h2>Authorized locations</h2><p>Choose a location to review its work. Each workflow checks access separately.</p></div><div className="location-grid">{state.locations.map(location => <a className="location-card" key={location.locationId} href={`/?location=${location.locationId}`}><span className="location-card__copy"><strong>{location.name}</strong><span>{state.roleLabel}</span></span></a>)}</div></section>
  </>;
}
export default async function Home({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="home" searchParams={searchParams}>{state => <Overview state={state} />}</BusinessShell>;
}
