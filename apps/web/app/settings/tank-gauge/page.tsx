import { BusinessShell, RequireLocation } from '../../business-shell';
import { TankGaugeClient } from './tank-gauge-client';
import '../register/register.css';
import './tank-gauge.css';

/** Settings → Tank gauge (owner, 12 Dec 2026): the station's tank gauge sends live levels, deliveries and alarms. */
export default async function TankGaugeSettingsPage({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="settings" searchParams={searchParams}>{({ selection }) => selection.kind === 'location'
    ? <TankGaugeClient key={selection.location.locationId} locationId={selection.location.locationId} />
    : <RequireLocation selection={selection} />}</BusinessShell>;
}
