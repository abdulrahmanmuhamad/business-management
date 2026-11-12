'use client';
import type { LocationSettings } from '@bm/database';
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
        <tbody>{primaryOwner ? <OwnerLocationList locations={locations} /> : locations.map(location => <LocationRow key={location.locationId} location={location} entities={[]} />)}</tbody></table></div>
    </section>
  </div>;
}
function OwnerLocationList({ locations }: { readonly locations: readonly { locationId: string; name: string }[] }) {
  const entities = useAuthorizedRead<{ items: ApiRecord[] }>('/api/v1/legal-entities');
  return <>{locations.map(location => <LocationRow key={location.locationId} location={location} entities={entities.data?.items ?? []} />)}</>;
}
function LocationRow({ location, entities }: { readonly location: { locationId: string; name: string }; readonly entities: readonly ApiRecord[] }) {
  const read = useAuthorizedRead<LocationSettings>(`/api/v1/locations/${location.locationId}/settings`);
  const data = read.data, name = data?.name ?? location.name;
  return <tr><th scope="row"><strong>{name}</strong>{data ? <small>{data.type === 'restaurant' ? 'Restaurant' : 'Gas station'} · {zoneName(data.timezone)}</small> : <small>{read.loading ? 'Loading current configuration…' : 'Configuration unavailable under current authority.'}</small>}</th>
    <td>{String(entities.find(item => item.id === data?.legal_entity_id)?.name ?? '—')}</td>
    <td>{data ? <span className={`status-pill ${data.type === 'restaurant' ? '' : 'status-pill--ok'}`}>{data.type === 'restaurant' ? 'No gas-only modules' : 'Configured'}</span> : null}</td>
    <td><a className="module-link" href={`/settings?location=${location.locationId}`}>Open settings<span className="visually-hidden"> for {name}</span></a></td></tr>;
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
