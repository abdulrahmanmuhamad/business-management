import {withApplicationTransaction,withWorkerTransaction,type DatabasePool} from './pool.js';

export interface OperationalReportRequest {
 readonly location_ids:readonly string[];
 readonly period:'daily'|'weekly'|'monthly'|'yearly'|'custom';
 readonly from_date:string; readonly through_date:string; readonly format:'json';
}
interface ReportSession {readonly sessionId:string;readonly supportGrantId?:string}
export function getOperationalReportLocation(pool:DatabasePool,input:ReportSession&{locationId:string}){
 return withApplicationTransaction(pool,async c=>{
  const r=await c.query<{result:{id:string;name:string;location_type:'gas_station'|'restaurant'}}>('SELECT bm.reporting_location_identity($1,$2,$3) result',[input.sessionId,input.supportGrantId??null,input.locationId]);
  if(!r.rows[0])throw Error('Report unavailable.');return r.rows[0].result;
 });
}
export function discoverOperationalReports<T=Record<string,unknown>>(pool:DatabasePool,input:ReportSession&{locationId:string;anchorId?:string;afterId?:string;limit?:number}) {
 return withApplicationTransaction(pool,async c=>{
  const r=await c.query<{result:{items:T[];next_id:string|null}}>('SELECT bm.reporting_discover($1,$2,$3,$4,$5,$6) result',
   [input.sessionId,input.supportGrantId??null,input.locationId,input.anchorId??null,input.afterId??null,input.limit??20]);
  if(!r.rows[0])throw Error('Report unavailable.');return r.rows[0].result;
 });
}
export function requestOperationalReport(pool:DatabasePool,input:ReportSession&{command:OperationalReportRequest;idempotencyKey:string}) {
 return withApplicationTransaction(pool,async c=>{
  const r=await c.query<{result:{operation_id:string}}>('SELECT bm.reporting_request($1,$2,$3::jsonb,$4) result',
   [input.sessionId,input.supportGrantId??null,JSON.stringify(input.command),input.idempotencyKey]);
  if(!r.rows[0])throw Error('Report unavailable.');return r.rows[0].result;
 });
}
export function readOperationalReport<T=Record<string,unknown>>(pool:DatabasePool,input:ReportSession&{
 kind:'report'|'status'|'rows'|'inputs';id:string;afterOrdinal?:string;limit?:number;
}) {
 return withApplicationTransaction(pool,async c=>{
  // Publication atomically updates the request and job. The status capability
  // reads both in separate statements, which must share one snapshot.
  if(input.kind==='status')await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  const r=await c.query<{result:T}>('SELECT bm.reporting_read($1,$2,$3,$4,$5::bigint,$6) result',
   [input.sessionId,input.supportGrantId??null,input.kind,input.id,input.afterOrdinal??'0',input.limit??50]);
  if(!r.rows[0])throw Error('Report unavailable.');return r.rows[0].result;
 });
}
export interface ReportingClaim {readonly status:'claimed'|'idle'|'quarantined';readonly job_id?:string;readonly attempt_number?:number;readonly lease_token?:string;readonly job_version?:number}
export function claimOperationalReport(pool:DatabasePool) {
 return withWorkerTransaction(pool,async c=>{
  const row=(await c.query<{result:ReportingClaim}>('SELECT bm.reporting_claim(30) result')).rows[0];
  if(!row)throw Error('Report claim unavailable.');return row.result;
 });
}
export function settleOperationalReport(pool:DatabasePool,claim:ReportingClaim) {
 if(claim.status!=='claimed'||!claim.job_id||!claim.attempt_number||!claim.lease_token||!claim.job_version)throw TypeError('Invalid reporting claim.');
 return withWorkerTransaction(pool,async c=>{
  await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  const row=(await c.query<{result:{status:'succeeded'|'stale'|'quarantined'}}> ('SELECT bm.reporting_settle($1,$2,$3,$4) result',
   [claim.job_id,claim.attempt_number,claim.lease_token,claim.job_version])).rows[0];
  if(!row)throw Error('Report settlement unavailable.');return row.result;
 });
}
export async function processOneOperationalReport(pool:DatabasePool) {
 await withWorkerTransaction(pool,c=>c.query('SELECT bm.reporting_schedule()'));
 const claim=await claimOperationalReport(pool);
 return claim.status==='claimed'?settleOperationalReport(pool,claim):{status:claim.status};
}
