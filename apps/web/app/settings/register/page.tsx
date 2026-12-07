import { BusinessShell, RequireLocation } from '../../business-shell';
import { RegisterClient } from './register-client';
import './register.css';

/** Settings → Register connection (owner, 6 Dec 2026): the store's register sends its sales live. */
export default async function RegisterSettingsPage({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="settings" searchParams={searchParams}>{({ selection }) => selection.kind === 'location'
    ? <RegisterClient key={selection.location.locationId} locationId={selection.location.locationId} />
    : <RequireLocation selection={selection} />}</BusinessShell>;
}
