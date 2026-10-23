import { withApplicationTransaction } from '@bm/database';
import { policyPool, type authenticatedContext } from './server-context';

// UI metadata adapter over the existing runtime role and support-grant RLS.
// Selectors come exclusively from the resolved authenticated session policy.
export async function activeSupportExpiry(current: NonNullable<Awaited<ReturnType<typeof authenticatedContext>>>): Promise<string> {
  return withApplicationTransaction(policyPool(), async client => {
    await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.actor_id',$2,true),set_config('app.support_grant_id',$3,true)",
      [current.policy.tenantId, current.session.user.id, current.policy.supportGrantId]);
    const result = await client.query<{ ends_at: Date }>(`SELECT ends_at FROM bm.support_grants
      WHERE id=$1 AND tenant_id=bm.current_tenant_id() AND administrator_user_id=bm.current_actor_id()
      AND status='approved' AND scope_contract_version=1 AND starts_at<=statement_timestamp() AND statement_timestamp()<ends_at
      AND bm.is_active_platform_administrator(administrator_user_id)`, [current.policy.supportGrantId]);
    const expiry = result.rows[0]?.ends_at;
    if (!expiry) throw new Error('Support approval is no longer active.');
    return expiry.toISOString();
  });
}
