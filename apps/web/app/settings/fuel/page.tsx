import { BusinessShell, RequireLocation } from '../../business-shell';
import { FuelEarningsClient } from './fuel-earnings-client';
import './fuel-earnings.css';

/** Settings → Fuel (owner, 19 Nov 2026; canvas "FuelSetup"): how this station earns from gas. */
export default async function FuelEarningsPage({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="settings" searchParams={searchParams}>{({ selection }) => selection.kind === 'location'
    ? <FuelEarningsClient key={selection.location.locationId} locationId={selection.location.locationId} />
    : <RequireLocation selection={selection} />}</BusinessShell>;
}
