import { BusinessShell, ChooseLocation, RequireLocation } from '../business-shell';
import { AdministrationClient } from './administration-client';
import { EnrollmentInvitationsClient } from './enrollment-invitations-client';
import { canManageEnrollment } from '../../lib/enrollment-authority';
import { canUseLocationAccessSetup } from '../../lib/operations-admin';
import { PncSetupCard } from './pnc-setup-card';
import { OwnerPeople } from './owner-people';
import { OwnerLocations } from './owner-locations';
import { PatternScreenClient } from './pattern-screen-client';
import { authorize } from '@bm/domain';
import { LastChanged } from './last-changed';

interface AdministrationPageProps { readonly searchParams: Promise<{ readonly location?: string | readonly string[]; readonly view?: string; readonly screen?: string }> }
export default async function AdministrationPage({ searchParams }: AdministrationPageProps) {
  const query = await searchParams;
  const view = ['people', 'locations', 'entities', 'modules', 'support'].includes(query.view ?? '') ? query.view as 'people' | 'locations' | 'entities' | 'modules' | 'support' : 'modules';
  return <BusinessShell active={query.view === 'people' ? 'people' : query.view === 'locations' ? 'locations' : 'administration'} searchParams={searchParams}>{({ selection, role, storePartner, current, locations }) => {
    const owner = role === 'primary_owner' || role === 'partner';
    // FX-03 / UX-04: business-wide pages (People, Locations, Legal entities, Support) work on All locations. Location
    // setup (Operational setup and the location-scoped legacy administration) needs an exact location, chosen by the
    // person: never the first one in the list.
    const businessWide = view !== 'modules' && (role === 'primary_owner' || (role === 'partner' && authorize(current.policy, { feature: 'memberships', action: 'manage_assignments', mutation: true }).allowed) || (role === 'manager' && view === 'people') || (storePartner && view === 'locations'));
    const explicit = selection.kind === 'location';
    const location = explicit ? selection.location : businessWide ? locations[0] : undefined;
    if (!location) return selection.kind === 'all'
      ? <ChooseLocation title={view === 'modules' ? 'Operational setup' : 'Administration'} purpose="Choose the location you want to set up." locations={locations}
        hrefFor={(id) => `/administration?${new URLSearchParams({ location: id, view, ...(query.screen === 'pattern' ? { screen: 'pattern' } : {}) }).toString()}`} />
      : <RequireLocation selection={selection} />;
    const locationId = location.locationId;
    // Owner, 17 Nov 2026: managers use the owner's People page for the people at their stores (Employee <-> Manager only).
    const managerPeople = role === 'manager' && view === 'people';
    // Owner, 18 Nov 2026: managers get the owner's Operational setup page for their stores, exactly as the owner sees it.
    // Daily operations switched off for this manager at this store means no setup here.
    const managerSetup = role === 'manager' && view === 'modules' &&
      authorize(current.policy, { locationId, feature: 'operations', action: 'manage_settings', fields: ['operations.*'], mutation: true }).allowed;
    const canManageMembership = managerPeople || authorize(current.policy, { feature: 'memberships', action: 'manage_assignments', mutation: true }).allowed;
    const canAccess = role === 'partner' ? authorize(current.policy, { locationId, feature: 'location_assignments', action: 'manage_assignments', mutation: true }).allowed : canUseLocationAccessSetup(current.policy, locationId);
    // A partner with only some stores sees his stores here and can open another one (owner, 24 Dec 2026).
    const partnerStores = storePartner && view === 'locations';
    const permitted = role === 'primary_owner' || current.policy.grants.some(grant => grant.feature === 'sales_categories' && (grant.locationId === null || grant.locationId === locationId)) || canManageMembership || canAccess || managerSetup || partnerStores;
    if (!permitted) return <section className="module-hero module-hero--warning"><h1>Owner authority required</h1><p>No delegated administration capability is available to this account.</p></section>;
    // Assignment-only partners cannot read the business-wide membership discovery
    // used by People. Keep their existing, location-scoped administration path.
    const ownerWorkspace = managerPeople || managerSetup || partnerStores || (owner && (role === 'primary_owner' || canManageMembership));
    const section = ownerWorkspace ? view === 'people' ? undefined : view : undefined;
    const admin = <AdministrationClient key={`${locationId}:${section ?? 'legacy'}`} locationId={locationId} explicitLocation={explicit} locationName={location.name} role={role} canCreateLocation={role === 'primary_owner' || storePartner} locations={locations} fullAdministration={ownerWorkspace} canManageAccess={canAccess}
      canManageCategories={role === 'primary_owner' || current.policy.grants.some(grant => grant.feature === 'sales_categories' && (grant.locationId === null || grant.locationId === locationId) && grant.actions.includes('edit'))}
      canManageDefinitions={role === 'primary_owner' || current.policy.grants.some(grant => grant.feature === 'sales_categories' && grant.locationId === null && (grant.actions.includes('create') || grant.actions.includes('edit')))} {...(section ? { section } : {})} />;
    if (!ownerWorkspace) return <>{canManageEnrollment(current.policy) && <EnrollmentInvitationsClient />}<PncSetupCard key={`pnc:${locationId}`} locationId={locationId} />{admin}</>;
    if (view === 'modules' && query.screen === 'pattern' && (owner || managerSetup)) return <PatternScreenClient key={locationId} locationId={locationId} locationName={location.name} />;
    return <div className="module-stack">
      {view === 'people' ? <OwnerPeople key={`${locationId}:${current.policy.tenantId}`} locationId={locationId} locations={locations} canInvite={canManageEnrollment(current.policy)} canManageMembership={canManageMembership} managerInvites={managerPeople} isOwner={role === 'primary_owner'} /> : <>{view !== 'locations' && <header className="owner-heading">{view === 'modules' && <p className="module-eyebrow">Make it yours</p>}<h1>{view === 'modules' ? 'Operational setup' : view === 'entities' ? 'Legal entities' : view === 'support' ? 'Support access' : 'Administration'}</h1><p>{view === 'support' ? 'Owner-approved, time-bounded access. Platform membership never grants business access.' : view === 'modules' ? 'Configure operational categories, modules and source mappings by location.' : 'Keep your business structure clear and your locations connected.'}</p></header>}
        {view === 'locations' && <OwnerLocations locations={locations} primaryOwner={role === 'primary_owner' || storePartner} currentName={location.name} />}
        {view === 'modules' && <><p className="owner-scope"><a className="text-link" href={`/setup?location=${locationId}`}>Setup checklist for {location.name} →</a></p><p className="owner-scope">Selected configuration: <strong>{location.name}</strong>{selection.kind === 'all' ? ' · Choose an exact location in the top bar to change this scope.' : ''}</p><a className="module-card owner-location-row" href={`/settings?location=${locationId}`}><strong>Location settings & operational modules</strong><span>About, calendar, Fuel, EBT, Lottery and other supported configuration →</span><LastChanged locationId={locationId} box="location_settings" /></a><details className="module-card" id="pnc-source-setup"><summary>PNC safe: Site Name, serial and cashier names</summary><PncSetupCard key={`pnc:${locationId}`} locationId={locationId} /></details></>}
        {view === 'support' && <section className="module-card"><h2>Support boundaries</h2><p>READ_ONLY permits approved reads. FULL permits only approved actions. Both require the exact location, record, field and time scope. Private Payroll and advances require their own sensitive scope. Genuine passkey verification remains required for privileged approvals.</p></section>}{admin}</>}
      {role === 'primary_owner' && (view === 'locations' || view === 'people') && <p className="admin-related field-note">{view === 'locations' ? <>Legal entities group related locations. <a className="text-link" href={`/administration?location=${selection.value}&view=entities`}>Open legal entities</a></> : <>Your accountant can look at and download the numbers you choose. <a className="text-link" href={`/accountants?location=${selection.value}`}>Open accountants</a><br />Time-bounded platform support is approved separately. <a className="text-link" href={`/administration?location=${selection.value}&view=support`}>Open support access</a></>}</p>}
    </div>;
  }}</BusinessShell>;
}
