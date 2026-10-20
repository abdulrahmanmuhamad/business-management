import { randomUUID } from 'node:crypto';
import type * as Database from '../../packages/database/src/index.js';
import { pncFixture,pncSyntheticFields,pncSyntheticRefs } from './pnc-ingestion-fixture.js';
type ReconciliationApi=Pick<typeof Database,'createTenantFoundation'|'provisionIdentity'|'provisionTenantPrimaryOwner'|'configurePncSource'|'capturePncCandidate'|'resolvePncCandidate'|'postPncReport'|'readPncComparison'|'createSafeDrop'>;
export async function reconciliationFixture(runtime:Database.DatabasePool,inspector:Database.DatabasePool,db:ReconciliationApi,options:{timezone?:string;start?:string;end?:string;minor?:string;cutoff?:string}={}){
 const f=await pncFixture(runtime,inspector,db,options);
 if(options.cutoff){const c=await inspector.connect();try{await c.query('BEGIN');await c.query("SELECT set_config('app.tenant_id',$1,true)",[f.tenant]);await c.query("UPDATE bm.location_pnc_reporting_policies SET cutoff_local_time=$3,version=version+1 WHERE tenant_id=$1 AND location_id=$2",[f.tenant,f.location,options.cutoff]);await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
 const start=options.start??pncSyntheticFields.starts_at,end=options.end??pncSyntheticFields.ends_at;
 const post=async(minor=options.minor??'260000',replacement?:Database.PncReport)=>{
  const candidate=await db.capturePncCandidate(runtime,{...f.base,evidenceId:await f.evidence(),evidenceVersion:1,shiftAssignmentId:null,overrideNote:'BM-019 isolated synthetic source',
   ...(replacement?{replacesReportId:replacement.id,expectedReplacedVersion:replacement.version}:{}),idempotencyKey:randomUUID()});
  const resolved=await db.resolvePncCandidate(runtime,{...f.base,candidateId:candidate.id,expectedVersion:candidate.version,
   fields:{...pncSyntheticFields,starts_at:start,ends_at:end,total:{currency:'USD',minor_units:minor}},fieldEvidence:pncSyntheticRefs,idempotencyKey:randomUUID()});
  return db.postPncReport(runtime,{...f.base,candidateId:candidate.id,expectedVersion:resolved.version,idempotencyKey:randomUUID()});
 };
 const report=await post();
 const window=await db.readPncComparison<Record<string,unknown>>(runtime,{...f.base,kind:'window',recordId:report.window_id});
 const command=(r=report):Database.PncReconcileCommand=>({scope:'ONE_MACHINE',machine_id:f.machine,reports:[{report_id:r.id,expected_report_version:r.version}],expected_window_config_version_id:String(window.config_version_id)});
 const drop=(minor='260000',at=start,category:Database.SafeDropCategory='PNC Safe')=>db.createSafeDrop(runtime,{...f.base,occurredAt:at,category,pncMachineId:null,amount:{currency:'USD',minorUnits:minor},idempotencyKey:randomUUID()});
 return {...f,post,report,window,command,drop,start,end};
}
