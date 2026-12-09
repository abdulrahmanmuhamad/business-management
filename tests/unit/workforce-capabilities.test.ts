import { describe, expect, it } from 'vitest';
import { workforceCapabilities } from '../../apps/web/lib/workforce-capabilities';
import type { AuthorizationSubject, EffectiveGrant } from '../../packages/domain/src/access';
const location = 'location-a';
function operations(actions: EffectiveGrant['actions'], fields = ['operations.*', 'payroll'], locationId = location): EffectiveGrant {
  return { locationId, feature: 'operations', actions, fields, canDelegate: false };
}
const capabilities = (grants: readonly EffectiveGrant[]) => workforceCapabilities({ grants }, location);
describe('FE03 R2 work review capability contract', () => {
  it('matches the canonical manager extra-time create grant without an unrelated Payroll feature', () => {
    expect(capabilities([operations(['create'])]).canCreateManagerUnscheduled).toBe(true);
    for(const grants of [[],[operations(['view'])],[operations(['create'],['operations.*'])],[operations(['create'],['payroll'])],[operations(['create'],['operations.*'],'location-b')],[operations(['create'],['operations.*']),operations(['create'],['payroll'])]]) {
      expect(capabilities(grants).canCreateManagerUnscheduled).toBe(false);
    }
  });
  it('exposes decisions without an unrelated Payroll feature grant', () => {
    expect(capabilities([operations(['view', 'edit', 'approve'])])).toMatchObject({ canReviewUnscheduled: true, canCorrectUnscheduled: true });
  });
  it('requires independently authorized list and decision access at this location', () => {
    for (const grants of [[], [operations(['view'])], [operations(['approve'])], [operations(['view', 'approve'], ['payroll'])], [operations(['view', 'approve'], ['operations.*'], 'location-b')]]) {
      expect(capabilities(grants).canReviewUnscheduled).toBe(false);
    }
  });
  it('does not combine fields from separate grants or infer correction from approval', () => {
    expect(capabilities([operations(['view', 'approve'])])).toMatchObject({ canReviewUnscheduled: true, canCorrectUnscheduled: false });
    expect(capabilities([operations(['view', 'edit', 'approve'], ['operations.*']), operations(['edit'], ['payroll'])]).canCorrectUnscheduled).toBe(false);
  });
  it('removes authority with revoked effective grants and respects READ_ONLY support', () => {
    expect(capabilities([])).toMatchObject({ canReviewUnscheduled: false, canCorrectUnscheduled: false });
    const support: AuthorizationSubject['support'] = { scopeContractVersion: 1, mode: 'READ_ONLY', locations: [location], recordTypes: ['operations'], publicActions: ['view', 'approve', 'edit'], publicFields: ['operations.*', 'payroll'] };
    expect(workforceCapabilities({ grants: [], support }, location)).toMatchObject({ canReviewUnscheduled: false, canCorrectUnscheduled: false, canCreateManagerUnscheduled: false });
  });
});
