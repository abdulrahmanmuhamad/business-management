import { BusinessShell } from '../business-shell';
import { DocumentsPage } from './documents-page';

/** Documents (owner, 16 Nov 2026): every location's files and folders, the Company area, Operations photos and the monthly fuel reconciliation. */
export default async function Documents({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="documents" searchParams={searchParams}>{(state) => {
    const locations = state.locations.map((location) => ({ id: location.locationId, name: location.name }));
    if (locations.length === 0) return <section className="module-hero"><h1>Documents</h1><p>No active locations are available.</p></section>;
    const initial = state.selection.kind === 'location' ? state.selection.location.locationId : locations[0]?.id ?? '';
    return <DocumentsPage locations={locations} initialLocation={initial} />;
  }}</BusinessShell>;
}
