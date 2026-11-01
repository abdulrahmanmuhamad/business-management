'use client';
import type { LocationSettings } from '@bm/database';
import { useAuthorizedRead } from '../use-authorized-read';
import type { ApiRecord } from '../module-client-utils';

export function OwnerLocations({ locations, primaryOwner }: { readonly locations: readonly { locationId: string; name: string }[]; readonly primaryOwner: boolean }) {
  return <section className="module-card"><h2>Your locations</h2><p>Open the existing operations workspace, configure a location or manage its team.</p>{primaryOwner ? <OwnerLocationList locations={locations} /> : locations.map(location => <LocationRow key={location.locationId} location={location} entities={[]} />)}</section>;
}
function OwnerLocationList({ locations }: { readonly locations: readonly { locationId: string; name: string }[] }) {
  const entities = useAuthorizedRead<{ items: ApiRecord[] }>('/api/v1/legal-entities');
  return locations.map(location => <LocationRow key={location.locationId} location={location} entities={entities.data?.items ?? []} />);
}
function LocationRow({ location, entities }: { readonly location: { locationId: string; name: string }; readonly entities: readonly ApiRecord[] }) {
  const read = useAuthorizedRead<LocationSettings>(`/api/v1/locations/${location.locationId}/settings`);
  return <article className="owner-location-row"><div><h3>{read.data?.name ?? location.name}</h3>{read.data ? <><p>{read.data.type === 'restaurant' ? 'Restaurant' : 'Gas station'} · {String(entities.find(item => item.id === read.data?.legal_entity_id)?.name ?? 'Legal entity name unavailable')}</p><small>{read.data.timezone} · Business-day cutoff {read.data.business_day_cutoff} · {read.data.currency}/2</small></> : <p>{read.loading ? 'Loading current configuration…' : 'Configuration unavailable under current authority.'}</p>}</div><div className="button-cluster"><a className="module-button" href={`/operations?location=${location.locationId}`}>Open workspace</a><a className="module-button module-button--secondary" href={`/settings?location=${location.locationId}`}>Configure</a><a className="module-button module-button--secondary" href={`/administration?location=${location.locationId}&view=people`}>Location team</a></div></article>;
}

export function EntityLocations({ entityId, locations }: { readonly entityId: string; readonly locations: readonly { locationId: string; name: string }[] }) {
  return <span>Locations: {locations.map(location => <EntityLocation key={location.locationId} entityId={entityId} location={location} />)}</span>;
}
function EntityLocation({ entityId, location }: { readonly entityId: string; readonly location: { locationId: string; name: string } }) {
  const read = useAuthorizedRead<LocationSettings>(`/api/v1/locations/${location.locationId}/settings`);
  return read.data?.legal_entity_id === entityId ? <a className="owner-entity-location" href={`/settings?location=${location.locationId}`}>{read.data.name}</a> : read.loading || read.error ? <small>{location.name}: relationship {read.loading ? 'loading' : 'unavailable'} · </small> : null;
}
