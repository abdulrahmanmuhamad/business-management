import { BusinessShell } from '../business-shell';
import { GuestsPage } from './guests-page';

/** Guest employees (owner, 15 Nov 2026): owners and partners for every location, managers for their own. */
export default async function Guests({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="guests" searchParams={searchParams}>{(state) => {
    if (state.role !== 'primary_owner' && state.role !== 'partner' && state.role !== 'manager')
      return <section className="module-hero"><h1>Guests</h1><p>Only the owner and managers add guests.</p></section>;
    const locations = state.locations.map((location) => ({ id: location.locationId, name: location.name }));
    if (locations.length === 0) return <section className="module-hero"><h1>Guests</h1><p>No active locations are available.</p></section>;
    const initial = state.selection.kind === 'location' ? state.selection.location.locationId : locations[0]?.id ?? '';
    return <GuestsPage locations={locations} initialLocation={initial} />;
  }}</BusinessShell>;
}
