import { BusinessShell } from '../business-shell';
import { canSelectAllManagedLocations } from '../../lib/ui-shell';
import { SalesPage } from '../landing/sales-page';

export default async function Sales({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="home" searchParams={searchParams}>{(state) => {
    const managing = state.role === 'primary_owner' || state.role === 'partner' || state.role === 'manager';
    if (!managing || state.selection.kind === 'none') return <section className="module-hero"><h1>Sales</h1><p>Sales are for owners and managers.</p></section>;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    return <SalesPage selection={state.selection.value} today={today} owner={state.role === 'primary_owner' || state.role === 'partner'}
      canPickAll={canSelectAllManagedLocations(state.locations)} locations={state.locations.map((location) => ({ id: location.locationId, name: location.name }))} />;
  }}</BusinessShell>;
}
