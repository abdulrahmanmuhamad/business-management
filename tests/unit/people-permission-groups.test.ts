import { describe, expect, it } from 'vitest';
import { permissionFeatures } from '@bm/domain';
import { groupPeoplePermissions, peoplePermissionLabel, peoplePermissionLabels } from '../../apps/web/app/administration/people-permission-groups';

describe('FE04-QA-01 complete person permission groups', () => {
  it('labels and retains all currently supported features, including formerly omitted sensitive grants', () => {
    expect(Object.keys(peoplePermissionLabels).toSorted()).toEqual([...permissionFeatures].sort());
    const grants = permissionFeatures.map((feature, index) => ({ id: String(index), feature, location_id: null, version: 1, actions: ['approve'], fields: ['*'], can_delegate: false, revoked_at: null }));
    const groups = groupPeoplePermissions(grants, 'A');
    expect(groups).toHaveLength(permissionFeatures.length);
    expect(groups.flatMap(group => group.grants)).toHaveLength(grants.length);
    for (const grant of grants) expect(groups.find(group => group.feature === grant.feature)?.grants).toEqual([grant]);
    expect(peoplePermissionLabel('support_grants')).toBe('Support approval');
    expect(peoplePermissionLabel('permissions')).toBe('Permission delegation');
  });
  it('keeps individual grants and revoked/expired history without combining action or delegation scopes', () => {
    const first = { id: 'approve', feature: 'support_grants', location_id: null, actions: ['approve'], fields: ['*'], can_delegate: false, version: 2, revoked_at: '2026-10-30T00:00:00Z' };
    const second = { id: 'view', feature: 'support_grants', location_id: null, actions: ['view'], fields: ['name'], can_delegate: true, version: 1, ends_at: '2026-01-01T00:00:00Z' };
    const groups = groupPeoplePermissions([first, second], 'A');
    expect(groups).toHaveLength(1); expect(groups[0]?.grants).toEqual([first, second]);
    expect(groups[0]?.grants[0]).toBe(first); expect(groups[0]?.grants[1]).toBe(second);
  });
  it('preserves only the selected exact location plus business-wide grants', () => {
    const grants = [{ id: 'global', feature: 'permissions', location_id: null }, { id: 'here', feature: 'operations', location_id: 'A' }, { id: 'other', feature: 'operations', location_id: 'B' }];
    expect(groupPeoplePermissions(grants, 'A').flatMap(group => group.grants.map(grant => grant.id)).sort()).toEqual(['global', 'here']);
    expect(groupPeoplePermissions(grants, 'B').flatMap(group => group.grants.map(grant => grant.id)).sort()).toEqual(['global', 'other']);
  });
  it('does not silently drop an unrecognized returned feature or expose its internal identifier', () => {
    const grant = { id: 'future', feature: 'internal_future_feature', location_id: null, actions: ['view'], version: 1 };
    expect(groupPeoplePermissions([grant], 'A')).toEqual([{ feature: 'internal_future_feature', label: 'Other permission', grants: [grant] }]);
    expect(peoplePermissionLabel(undefined)).toBe('Other permission'); expect(groupPeoplePermissions([], 'A')).toEqual([]);
  });
});
