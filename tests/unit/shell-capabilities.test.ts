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

describe('FE-01 R1 role-specific Administration capability', () => {
  const about: EffectiveGrant = { locationId: null, feature: 'about', actions: ['view'], fields: ['*'], canDelegate: false };
  const assignment: EffectiveGrant = { locationId: null, feature: 'location_assignments', actions: ['view', 'manage_assignments'], fields: ['*'], canDelegate: false };
  const operations: EffectiveGrant = { locationId: 'a', feature: 'operations', actions: ['view', 'create', 'edit'], fields: ['operations.*'], canDelegate: true };
  const schedules: EffectiveGrant = { locationId: 'a', feature: 'schedules', actions: ['view', 'create', 'edit', 'cancel', 'approve'], fields: ['schedule', 'operations.*'], canDelegate: true };

  it('shows the exact QA partner combination without Operations/Schedules or delegation authority', () => {
    expect(ids('partner', [about, assignment], ['a'])).toContain('administration');
    expect(ids('partner', [about, assignment], ['b'])).toContain('administration');
  });
  it('requires current action and location authority instead of a partner role alone', () => {
    expect(ids('partner', [about])).not.toContain('administration');
    expect(ids('partner', [about, { ...assignment, actions: ['view'] }])).not.toContain('administration');
    expect(ids('partner', [about, { ...assignment, locationId: 'a' }], ['b'])).not.toContain('administration');
    expect(ids('partner', [about], ['a'])).not.toContain('administration');
    expect(ids('partner', [about, assignment], [])).not.toContain('administration');
  });
  it('retains the manager ceiling including exact scope, delegation, actions and fields', () => {
    const base = [about, { ...assignment, locationId: 'a', canDelegate: true }];
    expect(ids('manager', base, ['a'])).not.toContain('administration');
    expect(ids('manager', [...base, operations, schedules], ['a'])).toContain('administration');
    expect(ids('manager', [...base, operations, schedules], ['b'])).not.toContain('administration');
    expect(ids('manager', [...base, { ...operations, canDelegate: false }, schedules], ['a'])).not.toContain('administration');
    expect(ids('manager', [...base, operations, { ...schedules, actions: ['view', 'create', 'edit', 'cancel'] }], ['a'])).not.toContain('administration');
    expect(ids('manager', [...base, operations, { ...schedules, fields: ['schedule'] }], ['a'])).not.toContain('administration');
    expect(ids('manager', [...base, operations, { ...schedules, locationId: 'b' }])).not.toContain('administration');
  });
  it('keeps owner reachability and excludes employee/support Administration entries', () => {
    const owner = authorizedNavigation(shellNavigation('primary_owner'), 'primary_owner', { grants: [assignment] }, ['a']);
    expect(owner.map(item => item.id)).toContain('administration');
    expect(ids('employee', [about, assignment])).not.toContain('administration');
    expect(authorizedNavigation(shellNavigation('support'), 'support', { grants: [assignment] }, ['a']).map(item => item.id)).not.toContain('administration');
  });
});

describe('Messages in the menu', () => {
  it('is there for everyone who belongs to a store, and never for support or without a store', () => {
    for (const role of ['employee', 'manager', 'partner'] as const) {
      expect(ids(role, [])).toContain('messages');
      expect(ids(role, [], [])).not.toContain('messages');
    }
    expect(shellNavigation('support').map(item => item.id)).not.toContain('messages');
  });
});

describe('FX-05 cash menu follows the cash workflow rule', () => {
  const operations = (locationId: string): EffectiveGrant => ({ locationId, feature: 'operations', actions: ['view'], fields: ['operations.*'], canDelegate: false });
  const cashIds = (role: 'manager' | 'partner' | 'employee' | 'support', locations: readonly string[], cash: ReadonlySet<string> | null | undefined) =>
    authorizedNavigation(shellNavigation(role), role, { grants: [operations('a'), operations('b')] }, locations, undefined, cash).map(item => item.id).filter(id => id === 'cash' || id === 'transfers');
  it('gives a manager the owner turned off no cash or transfer link, even with Operations view', () => {
    expect(cashIds('manager', ['a'], new Set())).toEqual([]);
  });
  it('keeps the links for a permitted manager', () => {
    expect(cashIds('manager', ['a'], new Set(['a']))).toEqual(['cash', 'transfers']);
  });
  it("does not let A's cash access open B", () => {
    expect(cashIds('manager', ['b'], new Set(['a']))).toEqual([]);
  });
  it('never defaults to allowed when the capability read is missing or failed', () => {
    expect(cashIds('partner', ['a'], null)).toEqual([]);
    expect(cashIds('partner', ['a'], undefined)).toEqual([]);
  });
  it('never shows cash to employees or support', () => {
    expect(cashIds('employee', ['a'], new Set(['a']))).toEqual([]);
    expect(cashIds('support', ['a'], new Set(['a']))).toEqual([]);
  });
});
