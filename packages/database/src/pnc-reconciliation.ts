import { withApplicationTransaction, withWorkerTransaction, type DatabasePool } from './pool.js';
import type { PncSession } from './pnc.js';
import type { PncJobClaim } from './pnc-worker.js';

export interface PncReconcileCommand {
 readonly scope: 'ONE_MACHINE' | 'ALL_APPLICABLE';
 readonly machine_id: string | null;
 readonly reports: readonly { readonly report_id: string; readonly expected_report_version: number }[];
 readonly expected_window_config_version_id: string;
}
export function enqueuePncReconciliation(pool: DatabasePool, input: PncSession & {
 readonly windowId: string; readonly command: PncReconcileCommand; readonly idempotencyKey: string;
}): Promise<{ operation_id: string }> {
 return withApplicationTransaction(pool, async client => {
  const response = await client.query<{result: {operation_id: string}}>(
   'SELECT bm.pnc_comparison_enqueue($1,$2,$3,$4,$5::jsonb,$6) AS result',
   [input.sessionId,input.supportGrantId??null,input.locationId,input.windowId,JSON.stringify(input.command),input.idempotencyKey]);
  if (!response.rows[0]) throw Error('PNC comparison unavailable.');
  return response.rows[0].result;
 });
}
export type PncComparisonRead = 'windows' | 'window' | 'overview' | 'current' | 'run' | 'history' | 'status' | 'inputs';
export function readPncComparison<T = Record<string, unknown>>(pool: DatabasePool, input: PncSession & {
 readonly kind: PncComparisonRead; readonly recordId?: string; readonly limit?: number;
 readonly afterId?: string; readonly afterVersion?: number; readonly asOf?: string; readonly authority?: string;
}): Promise<T> {
 return withApplicationTransaction(pool, async client => {
  const response=await client.query<{result:T}>(
   'SELECT bm.pnc_comparison_read($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10) AS result',
   [input.sessionId,input.supportGrantId??null,input.locationId,input.kind,input.recordId??null,input.limit??50,
    input.afterId??null,input.afterVersion??null,input.asOf??null,input.authority??null]);
  if (!response.rows[0]) throw Error('PNC comparison unavailable.');
  return response.rows[0].result;
 });
}
export function claimPncReconciliation(pool: DatabasePool): Promise<PncJobClaim> {
 return withWorkerTransaction(pool, async client => {
  const result=await client.query<{result:PncJobClaim}>('SELECT bm.pnc_comparison_claim(30) AS result');
  if(!result.rows[0]) throw Error('PNC claim unavailable.');
  return result.rows[0].result;
 });
}
export function settlePncReconciliation(pool: DatabasePool, claim: PncJobClaim): Promise<{
 status:'idle'|'stale'|'succeeded'|'quarantined'; result?:{resource_type:'reconciliation';resource_id:string};
}> {
 if(claim.status!=='claimed'||!claim.job_id||!claim.attempt_number||!claim.lease_token||!claim.job_version) throw TypeError('Invalid reconciliation claim.');
 return withWorkerTransaction(pool,async client=>{
  const result=await client.query<{result:Awaited<ReturnType<typeof settlePncReconciliation>>}>(
   'SELECT bm.pnc_comparison_settle($1,$2,$3,$4) AS result',[claim.job_id,claim.attempt_number,claim.lease_token,claim.job_version]);
  if(!result.rows[0])throw Error('PNC settlement unavailable.');
  return result.rows[0].result;
 });
}
export async function processOnePncReconciliation(pool: DatabasePool) {
 const claim=await claimPncReconciliation(pool);
 return claim.status==='claimed'?settlePncReconciliation(pool,claim):{status:claim.status};
}
