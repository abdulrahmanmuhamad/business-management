import { BusinessShell } from '../../business-shell';
import { LicensesPage } from './licenses-page';

export default async function Licenses({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[]; readonly license?: string }> }) {
  const query = await searchParams;
  return <BusinessShell active="documents" searchParams={searchParams}>{state => {
    if (!['primary_owner', 'partner', 'manager'].includes(state.role) || state.supportActive) return <section className="module-hero"><h1>Documents</h1><p>This page is unavailable.</p></section>;
    const selected = state.selection.kind === 'location' ? state.selection.location.locationId : null;
    return <LicensesPage key={selected ?? 'all'} locations={state.locations.map(location => ({ id: location.locationId, name: location.name }))}
      locationId={selected} initialLicense={query.license ?? null} />;
  }}</BusinessShell>;
}
