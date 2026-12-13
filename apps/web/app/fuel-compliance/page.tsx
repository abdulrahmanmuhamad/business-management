import { BusinessShell, RequireLocation } from '../business-shell';
import { TankComplianceClient } from './tank-compliance-client';
import './tank-compliance.css';

/** Tank compliance (owner, 13 Dec 2026): each month's leak tests (CSLD) per tank, and whether the month passed. */
export default async function TankCompliancePage({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="operations" searchParams={searchParams}>{({ selection }) => selection.kind === 'location'
    ? <TankComplianceClient key={selection.location.locationId} locationId={selection.location.locationId} />
    : <RequireLocation selection={selection} />}</BusinessShell>;
}
