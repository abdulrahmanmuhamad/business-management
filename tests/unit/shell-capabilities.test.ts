import { describe, expect, it } from 'vitest';
import { authorizedNavigation } from '../../apps/web/lib/shell-capabilities';
import { shellNavigation } from '../../apps/web/lib/ui-shell';
import type { EffectiveGrant } from '@bm/domain';

const grant = (locationId: string, feature: EffectiveGrant['feature'], fields: readonly string[]): EffectiveGrant =>
  ({ locationId, feature, actions: ['view'], fields, canDelegate: false });
const ids = (role: 'manager' | 'partner' | 'employee', grants: readonly EffectiveGrant[], locations = ['a', 'b']) =>
  authorizedNavigation(shellNavigation(role), role, { grants }, locations).map(item => item.id);

describe('FE-01 current server capability presentation', () => {
  it('keeps personal paths without inventing operational authority from a role', () => {
    for (const role of ['employee', 'manager', 'partner'] as const) {
      expect(ids(role, [])).toEqual(expect.arrayContaining(['home', 'my_entries', 'schedule', 'workforce', 'pay', 'notifications']));
      expect(ids(role, [])).not.toContain('operations');
      expect(ids(role, [])).not.toContain('reports');
      expect(ids(role, [])).not.toContain('administration');
    }
  });
  it('never combines reports and operations grants from different locations', () => {
    const grants = [grant('a', 'operations', ['operations.*']), grant('b', 'financial_reports', ['reports.*'])];
    expect(ids('manager', grants)).not.toContain('reports');
    expect(ids('partner', [...grants, grant('a', 'financial_reports', ['reports.*'])])).toContain('reports');
    expect(ids('partner', [...grants, grant('a', 'financial_reports', ['reports.*'])], ['b'])).not.toContain('reports');
  });
  it('requires the settings field and removes links when current grants are lost', () => {
    expect(ids('manager', [grant('a', 'about', ['name'])])).not.toContain('settings');
    expect(ids('manager', [grant('a', 'about', ['locations.settings'])])).toContain('settings');
    expect(ids('manager', [grant('a', 'operations', ['operations.*'])])).toContain('operations');
    expect(ids('manager', [])).not.toContain('operations');
    expect(ids('manager', [{ locationId: 'a', feature: 'location_assignments', actions: ['view', 'manage_assignments'], fields: ['*'], canDelegate: true }])).not.toContain('administration');
  });
  it('support receives only approved scoped destinations and no personal functions', () => {
    const navigation = authorizedNavigation(shellNavigation('support'), 'support', { grants: [], support: {
      scopeContractVersion: 1, mode: 'READ_ONLY', locations: ['a'], recordTypes: ['locations'], publicActions: ['view'], publicFields: ['locations.settings']
    } }, ['a']);
    expect(navigation.map(item => item.id)).toEqual(['home', 'settings']);
    expect(authorizedNavigation(shellNavigation('support'), 'support', { grants: [] }, ['a']).map(item => item.id)).toEqual(['home']);
  });
  it('does not turn an accidental employee evidence grant into the unsupported POS upload path', () => {
    const evidence: EffectiveGrant = { locationId: 'a', feature: 'evidence', actions: ['create'], fields: ['evidence'], canDelegate: false };
    expect(ids('employee', [evidence])).not.toContain('pos');
    expect(ids('manager', [evidence])).toContain('pos');
  });
});
