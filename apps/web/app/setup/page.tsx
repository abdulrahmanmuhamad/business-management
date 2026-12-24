import { BusinessShell, ChooseLocation, RequireLocation } from '../business-shell';
import { SetupHub } from './setup-hub';

/**
 * FX-09 / UX-03, UX-06: one setup journey per location. Progress is read from what is saved (FX-08 readiness); every
 * step opens the existing editor, so nothing is saved, activated or granted from here.
 */
export default async function SetupPage({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="settings" searchParams={searchParams}>{({ selection, role, storePartner, locations }) => {
    if (role === 'employee' || role === 'support') return <section className="module-hero"><h1>Location setup</h1><p>The owner and managers set up locations.</p></section>;
    if (selection.kind === 'all') return <ChooseLocation title="Location setup" purpose="Choose the location you want to set up." locations={locations} hrefFor={(id) => `/setup?location=${id}`} />;
    if (selection.kind !== 'location') return <RequireLocation selection={selection} />;
    return <SetupHub key={selection.location.locationId} locationId={selection.location.locationId} locationName={selection.location.name} owner={role === 'primary_owner' || role === 'partner' || storePartner} />;
  }}</BusinessShell>;
}
