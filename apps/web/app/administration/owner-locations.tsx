'use client';
import type { LocationReadiness, LocationSettings } from '@bm/database';
import { useAuthorizedRead } from '../use-authorized-read';
import type { ApiRecord } from '../module-client-utils';

export function OwnerLocations({ locations, primaryOwner, currentName, timezone }: { readonly locations: readonly { locationId: string; name: string }[]; readonly primaryOwner: boolean; readonly currentName: string; readonly timezone?: string }) {
  const dateLine = longDate(timezone);
  const openCreate = () => { const form = document.getElementById('create-location'); if (form instanceof HTMLDetailsElement) form.open = true; form?.scrollIntoView?.({ behavior: 'smooth' }); };
  return <div className="module-stack">
    <header className="owner-heading owner-heading--action"><div><p className="module-eyebrow">Business at a glance</p><h1>Locations</h1><p suppressHydrationWarning>{dateLine ? `${dateLine} · ` : ''}{currentName}</p></div>
      {primaryOwner ? <button type="button" className="module-button" onClick={openCreate}>Create location</button> : null}</header>
    <section className="module-card" aria-labelledby="locations-table-heading"><h2 id="locations-table-heading">Locations</h2>
      <div className="table-scroll"><table className="owner-table locations-table"><thead><tr><th scope="col">Location</th><th scope="col">Entity</th><th scope="col">Setup</th><th scope="col"><span className="visually-hidden">Actions</span></th></tr></thead>
        <tbody>{primaryOwner ? <OwnerLocationList locations={locations} /> : <ReadinessRows locations={locations} entities={[]} />}</tbody></table></div>
    </section>
  </div>;
}
function OwnerLocationList({ locations }: { readonly locations: readonly { locationId: string; name: string }[] }) {
  const entities = useAuthorizedRead<{ items: ApiRecord[] }>('/api/v1/legal-entities');
  return <ReadinessRows locations={locations} entities={entities.data?.items ?? []} />;
}

/**
 * FX-08 / UX-03: one bounded read for every listed location's setup readiness, derived on the server from what is
 * actually saved. A failed read shows "Unavailable", never "Ready"; missing data is never treated as complete.
 */
function ReadinessRows({ locations, entities }: { readonly locations: readonly { locationId: string; name: string }[]; readonly entities: readonly ApiRecord[] }) {
  const query = new URLSearchParams(locations.slice(0, 50).map(location => ['location', location.locationId])).toString();
  const readiness = useAuthorizedRead<{ items: LocationReadiness[] }>(`/api/v1/setup-readiness?${query}`);
  return <>{locations.map(location => <LocationRow key={location.locationId} location={location} entities={entities}
    readiness={readiness.data?.items.find(item => item.location_id === location.locationId) ?? null} readinessState={readiness.loading && readiness.data === null ? 'loading' : readiness.error !== '' && readiness.data === null ? 'unavailable' : 'loaded'} />)}</>;
}

const checkText: Record<string, string> = {
  legal_identity: 'Choose its legal entity', calendar: 'Set its time zone and business day', pnc_safe: 'Set up its PNC safe', pnc_site_name: 'Enter the PNC Site Name',
  staff: 'Add the people who work here', pay_schedule: 'Choose a pay schedule', pay_rates: 'Set pay rates'
};
/** Where each missing step is fixed: existing editors only; nothing is saved from here. */
export function readinessAction(code: string, locationId: string): string {
  switch (code) {
    case 'pnc_safe': case 'pnc_site_name': return `/administration?location=${locationId}&view=modules#pnc-source-setup`;
    case 'staff': return `/administration?location=${locationId}&view=people`;
    case 'pay_schedule': case 'pay_rates': return `/pay?location=${locationId}`;
    default: return `/settings?location=${locationId}`;
  }
}
export function readinessLabel(status: LocationReadiness['status'] | 'unavailable' | 'loading'): { readonly text: string; readonly tone: string } {
  switch (status) {
    case 'ready': return { text: 'Ready', tone: 'status-pill--ok' };
    case 'setup_needed': return { text: 'Setup needed', tone: 'status-pill--warning' };
    case 'draft': return { text: 'Draft', tone: '' };
    case 'loading': return { text: 'Checking…', tone: '' };
    default: return { text: 'Unavailable', tone: '' };
  }
}

function LocationRow({ location, entities, readiness, readinessState }: { readonly location: { locationId: string; name: string }; readonly entities: readonly ApiRecord[];
  readonly readiness: LocationReadiness | null; readonly readinessState: 'loading' | 'unavailable' | 'loaded' }) {
  const read = useAuthorizedRead<LocationSettings>(`/api/v1/locations/${location.locationId}/settings`);
  const data = read.data, name = data?.name ?? location.name;
  return <tr><th scope="row"><strong>{name}</strong>{data ? <small>{data.type === 'restaurant' ? 'Restaurant' : 'Gas station'} · {zoneName(data.timezone)}</small> : <small>{read.loading ? 'Loading current configuration…' : 'Configuration unavailable under current authority.'}</small>}</th>
    <td>{String(entities.find(item => item.id === data?.legal_entity_id)?.name ?? '—')}</td>
    <td>{(() => {
      const status = readinessState === 'loaded' ? readiness?.status ?? 'unavailable' : readinessState;
      const label = readinessLabel(status);
      const missing = readiness?.checks.filter(check => check.required && (check.state === 'missing' || check.state === 'ambiguous')) ?? [];
      return <><span className={`status-pill ${label.tone}`}>{label.text}</span>
        {missing.length > 0 ? <ul className="readiness-missing">{missing.map(check => <li key={check.code}><a className="text-link" href={readinessAction(check.code, location.locationId)}>
          {check.state === 'ambiguous' ? 'More than one PNC safe is active: keep exactly one' : checkText[check.code] ?? check.code}{check.code === 'pay_rates' && typeof check.count === 'number' ? ` (${check.count} ${check.count === 1 ? 'person' : 'people'})` : ''}</a></li>)}</ul> : null}
        {readiness?.checks.some(check => check.state === 'redacted') ? <small className="field-note">Pay setup is checked by the owner.</small> : null}</>;
    })()}</td>
    <td><a className="module-link" href={`/setup?location=${location.locationId}`}>Setup checklist<span className="visually-hidden"> for {name}</span></a>{' · '}<a className="module-link" href={`/settings?location=${location.locationId}`}>Open settings<span className="visually-hidden"> for {name}</span></a></td></tr>;
}
function zoneName(zone: string): string {
  try { return `${new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longGeneric' }).formatToParts(new Date()).find(part => part.type === 'timeZoneName')?.value ?? zone}`; } catch { return zone; }
}

export function EntityLocations({ entityId, locations }: { readonly entityId: string; readonly locations: readonly { locationId: string; name: string }[] }) {
  return <span>Locations: {locations.map(location => <EntityLocation key={location.locationId} entityId={entityId} location={location} />)}</span>;
}
function EntityLocation({ entityId, location }: { readonly entityId: string; readonly location: { locationId: string; name: string } }) {
  const read = useAuthorizedRead<LocationSettings>(`/api/v1/locations/${location.locationId}/settings`);
  return read.data?.legal_entity_id === entityId ? <a className="owner-entity-location" href={`/settings?location=${location.locationId}`}>{read.data.name}</a> : read.loading || read.error ? <small>{location.name}: relationship {read.loading ? 'loading' : 'unavailable'} · </small> : null;
}

function longDate(timezone?: string): string {
  try { return new Intl.DateTimeFormat('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', ...(timezone ? { timeZone: timezone } : {}) }).format(new Date()); } catch { return ''; }
}
