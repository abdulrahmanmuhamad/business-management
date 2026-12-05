import { BusinessShell } from '../business-shell';
import { CashPage } from './cash-page';

/** Cash reconciliation (owner, 16 Nov 2026): 1's and 5's and Weekend Safe Drop on hand, pickups and history. */
export default async function Cash({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="cash" searchParams={searchParams}>{(state) => {
    const locations = state.locations.filter((location) => location.role !== 'employee').map((location) => ({ id: location.locationId, name: location.name }));
    if (locations.length === 0) return <section className="module-hero"><h1>Cash reconciliation</h1><p>No locations are available to you here.</p></section>;
    const chosen = state.selection.kind === 'location' ? state.selection.location.locationId : '';
    // FX-03 / UX-04: with several locations and none chosen, the person picks one; with only one there is nothing to choose.
    const initial = locations.some((location) => location.id === chosen) ? chosen : locations.length === 1 ? locations[0]?.id ?? '' : '';
    return <CashPage locations={locations} initialLocation={initial} />;
  }}</BusinessShell>;
}
