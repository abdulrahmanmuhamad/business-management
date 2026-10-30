import type { PermissionFeature } from '@bm/domain';
import type { ApiRecord } from '../module-client-utils';

export const peoplePermissionLabels: Readonly<Record<PermissionFeature, string>> = {
  operations: 'Operations', schedules: 'Scheduling', financial_reports: 'Operational reports',
  payroll: 'Payroll', employee_rates: 'Employee rates', about: 'Location settings',
  sales_categories: 'Sales categories', location_assignments: 'Location assignments',
  memberships: 'Business membership', advances: 'Private advances', evidence: 'Evidence',
  support_grants: 'Support approval', permissions: 'Permission delegation',
  profitability: 'Profitability access', margins: 'Margin access', bank_card_data: 'Bank and card data',
  tax_review_flags: 'Tax review flags', integration_settings: 'Integration settings', retention: 'Retention settings'
};

export function peoplePermissionLabel(feature: unknown): string {
  return typeof feature === 'string' && Object.hasOwn(peoplePermissionLabels, feature)
    ? peoplePermissionLabels[feature as PermissionFeature] : 'Other permission';
}

export interface PeoplePermissionGroup {
  readonly feature: string;
  readonly label: string;
  readonly grants: readonly ApiRecord[];
}

/** Display only: retain exact records, versions, actions and fields for review.
 * The label vocabulary never decides which authorized grants exist. */
export function groupPeoplePermissions(grants: readonly ApiRecord[], locationId: string): readonly PeoplePermissionGroup[] {
  const groups = new Map<string, ApiRecord[]>();
  for (const grant of grants) {
    if (grant.location_id !== null && grant.location_id !== locationId) continue;
    const feature = typeof grant.feature === 'string' ? grant.feature : '';
    const rows = groups.get(feature) ?? [];
    rows.push(grant);
    groups.set(feature, rows);
  }
  const order = Object.keys(peoplePermissionLabels);
  const rank = (feature: string) => { const index = order.indexOf(feature); return index < 0 ? order.length : index; };
  return [...groups].map(([feature, rows]) => ({ feature, label: peoplePermissionLabel(feature), grants: rows }))
    .sort((a, b) => rank(a.feature) - rank(b.feature));
}
