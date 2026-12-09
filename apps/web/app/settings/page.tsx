import { BusinessShell, RequireLocation } from '../business-shell';
import { SettingsClient } from './settings-client';
import { authorize } from '@bm/domain';
export default async function SettingsPage({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="settings" searchParams={searchParams}>{({ selection, current }) => selection.kind === 'location'
    ? <SettingsClient key={selection.location.locationId} locationId={selection.location.locationId} canExportCustomer={current.policy.membership?.role === 'primary_owner' && current.policy.support === undefined} canConfigureOperations={current.policy.membership?.role !== 'employee' && authorize(current.policy, { locationId: selection.location.locationId, feature: 'operations', action: 'manage_settings', fields: ['operations.*'], mutation: true }).allowed} /> : <RequireLocation selection={selection} />}</BusinessShell>;
}
