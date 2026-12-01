import { randomUUID } from 'node:crypto';
import { existsSync,readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import type { PoolClient } from 'pg';
import { afterAll,expect,it } from 'vitest';
import * as db from '@bm/database';
import { reconciliationFixture } from '../support/pnc-reconciliation-fixture.js';
import { pncSyntheticFields,pncSyntheticRefs } from '../support/pnc-ingestion-fixture.js';
import { writeQueryPlanEvidence } from '../support/test-evidence.js';
if(existsSync('.env'))process.loadEnvFile('.env');
let runtime=db.createDatabasePool(process.env.TEST_DATABASE_URL??''),inspector=db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??''),worker=db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL??'');
afterAll(async()=>{
 try{
  // These synthetic sources are posted by authorized review, leaving their
  // capture jobs for durable settlement. Follow the established PNC fixture
  // cleanup so another suite never consumes this suite's work as its own image.
  while((await db.processOnePncReconciliation(worker)).status!=='idle'){/* drain */}
  while((await db.processOnePncFoundationJob(worker)).status!=='idle'){/* drain */}
 }finally{await Promise.all([runtime.end(),inspector.end(),worker.end()]);}
});
const require=createRequire(new URL('../../packages/contracts/package.json',import.meta.url));
const Ajv=require('ajv/dist/2020.js').default,formats=require('ajv-formats').default,ajv=new Ajv({strict:false});formats(ajv);ajv.addSchema(JSON.parse(readFileSync('docs/m0/contracts/schemas.json','utf8')),'bm');
const runSchema=ajv.compile({$ref:'bm#/$defs/PncReconciliation'}),windowSchema=ajv.compile({$ref:'bm#/$defs/PncWindow'}),eventSchema=ajv.compile({$ref:'bm#/$defs/PncRunPayload'});
type Row=Record<string,unknown>;
async function run(f:Awaited<ReturnType<typeof reconciliationFixture>>,command=f.command()){
 const op=await db.enqueuePncReconciliation(runtime,{...f.base,windowId:f.report.window_id,command,idempotencyKey:randomUUID()});
 let receipt:Row={};
 // Shared queue may contain accepted operations from earlier cases; drain its
 // exact finite backlog, never retry a failed calculation or hide failures.
 for(let n=0;n<100;n++){
  const claim=await db.claimPncReconciliation(worker);expect(claim.status).toBe('claimed');
  await db.settlePncReconciliation(worker,claim);
  receipt=await db.readPncComparison(runtime,{...f.base,kind:'status',recordId:op.operation_id});if(receipt.state==='succeeded')break;
 }
 expect(receipt.state).toBe('succeeded');
 const result=await db.readPncComparison<Row>(runtime,{...f.base,kind:'run',recordId:String((receipt.result as Row).resource_id)});
 expect(runSchema(result),JSON.stringify(runSchema.errors)).toBe(true);return result;
}
async function inspectTenant<T>(tenant:string,fn:(c:PoolClient)=>Promise<T>){const c=await inspector.connect();try{await c.query('BEGIN');await c.query("SELECT set_config('app.tenant_id',$1,true)",[tenant]);const r=await fn(c);await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
it('R1 publishes exact aggregates beyond individual bigint limits and reopens immutable history',async()=>{
 const max='9223372036854775807',f=await reconciliationFixture(runtime,inspector,db,{minor:max});
 expect(()=>f.drop('9223372036854775808')).toThrow('exceeds the exact storage bound');
 await f.drop(max);
 const first=await run(f);expect(first.status).toBe('matched');
 expect(first.recorded_total).toEqual({currency:'USD',minor_units:max});
 expect(first.difference).toEqual({currency:'USD',minor_units:'0'});
 await f.drop(max);
 const second=await run(f);expect(second.status).toBe('mismatch');
 expect(second.recorded_total).toEqual({currency:'USD',minor_units:'18446744073709551614'});
 expect(second.difference).toEqual({currency:'USD',minor_units:'-9223372036854775807'});
 // Confirm BM019-QA-01 against the actual rejected candidate's canonical schema.
 const legacy=new Ajv({strict:false});formats(legacy);
 legacy.addSchema(JSON.parse(execFileSync('git',['show','ef108971225fed1ded08397f7bc943d045900725:docs/m0/contracts/schemas.json'],{encoding:'utf8'})),'rejected');
 const rejected=legacy.compile({$ref:'rejected#/$defs/PncReconciliation'});
 expect(rejected(second)).toBe(false);
 expect(rejected.errors).toEqual(expect.arrayContaining([expect.objectContaining({instancePath:'/scope_results/0/recorded_total/minor_units',keyword:'pattern'})]));
 await f.drop(max);
 const third=await run(f);expect(third.status).toBe('mismatch');
 expect(third.recorded_total).toEqual({currency:'USD',minor_units:'27670116110564327421'});
 expect(third.difference).toEqual({currency:'USD',minor_units:'-18446744073709551614'});
 expect(third.drop_revisions).toHaveLength(3);
 expect((third.scope_results as Row[])[0]).toMatchObject({recorded_total:third.recorded_total,difference:third.difference});
 const history=await db.readPncComparison<{items:Row[]}>(runtime,{...f.base,kind:'history',recordId:f.report.window_id});
 expect(history.items.map(r=>r.id)).toEqual([first.id,second.id,third.id]);
 for(const original of [first,second,third]){
  const reopened=await db.readPncComparison<Row>(runtime,{...f.base,kind:'run',recordId:String(original.id)});
  expect(runSchema(reopened),JSON.stringify(runSchema.errors)).toBe(true);
  expect(reopened).toEqual({...original,status:original===third?'mismatch':'stale'});
 }
});
it('R1 keeps incompatible-currency totals null and refuses missing source coverage',async()=>{
 const {migrationFixture}=await import('../support/settings-migration-fixture.js');
 const legacy=await migrationFixture('079_bm025_supported_currency_precision.sql');expect(legacy.run().status).toBe(0);
 const current={runtime,inspector,worker};
 runtime=legacy.runtime;inspector=legacy.owner;
 const legacyWorkerUrl=new URL(process.env.TEST_WORKER_DATABASE_URL??'');
 const legacyName=(await legacy.owner.query('SELECT current_database() name')).rows[0]?.name;legacyWorkerUrl.pathname='/'+String(legacyName);
 worker=db.createDatabasePool(legacyWorkerUrl.toString());
 try {
 const f=await reconciliationFixture(runtime,inspector,db);
 // Configure only this synthetic location, then create a genuine EUR revision;
 // never rewrite an economic input to simulate the incompatible currency.
 await inspectTenant(f.tenant,c=>c.query("UPDATE bm.locations SET currency='EUR',version=version+1 WHERE tenant_id=$1 AND id=$2",[f.tenant,f.location]));
 await db.createSafeDrop(runtime,{...f.base,occurredAt:f.start,category:'PNC Safe',pncMachineId:null,amount:{currency:'EUR',minorUnits:'9223372036854775807'},idempotencyKey:randomUUID()});
 await inspectTenant(f.tenant,c=>c.query("UPDATE bm.locations SET currency='USD',version=version+1 WHERE tenant_id=$1 AND id=$2",[f.tenant,f.location]));
 const invalid=await run(f);
 expect(invalid).toMatchObject({status:'needs_attention',recorded_total:null,machine_total:null,difference:null,scope_results:[]});
 const candidate=await db.capturePncCandidate(runtime,{...f.base,evidenceId:await f.evidence(),evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic missing coverage',idempotencyKey:randomUUID()});
 const revision=await db.resolvePncCandidate(runtime,{...f.base,candidateId:candidate.id,expectedVersion:candidate.version,
  fields:{...pncSyntheticFields,coverage_evidence:{claim:'UNRESOLVED',source_machine_identifiers:[],source_statement:null}},fieldEvidence:pncSyntheticRefs,idempotencyKey:randomUUID()});
 expect(revision.status).toBe('needs_attention');
 await expect(db.postPncReport(runtime,{...f.base,candidateId:candidate.id,expectedVersion:revision.version,idempotencyKey:randomUUID()})).rejects.toThrow();
 expect(await db.readPncComparison(runtime,{...f.base,kind:'current',recordId:f.report.window_id})).toEqual(invalid);
 } finally {await worker.end();({runtime,inspector,worker}=current);}
});
it('R1 PostgreSQL numeric and JSON transport support the declared aggregate magnitude boundary',async()=>{
 const result=await inspector.query("SELECT jsonb_build_object('currency','USD','minor_units',repeat('9',131072)::numeric::text) AS total, jsonb_build_object('currency','USD','minor_units',('-'||repeat('9',131072))::numeric::text) AS difference");
 for(const [key,name] of [['total','PncNonnegativeAggregateMoney'],['difference','PncSignedAggregateMoney']] as const){
  const validate=ajv.compile({$ref:'bm#/$defs/'+name});expect(validate(result.rows[0][key]),JSON.stringify(validate.errors)).toBe(true);
 }
 await expect(inspector.query("SELECT ('1'||repeat('0',131072))::numeric")).rejects.toMatchObject({code:'22003'});
});
it('uses exact report-minus-recorded arithmetic, zero tolerance, immutable versions and reference-only events',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db);await f.drop();expect(windowSchema(f.window),JSON.stringify(windowSchema.errors)).toBe(true);
 let result=await run(f);expect(result.status).toBe('matched');expect(result.difference).toEqual({currency:'USD',minor_units:'0'});let head=f.report;
 const first=result;
 for(const [minor,difference] of [['259999','-1'],['260001','1'],['255000','-5000']]){
  const report=await f.post(minor,head);head=report;
  result=await run(f,f.command(report));expect(result.status).toBe('mismatch');expect(result.difference).toEqual({currency:'USD',minor_units:difference});
 }
 const old=await db.readPncComparison<Row>(runtime,{...f.base,kind:'run',recordId:String(first.id)});expect(old.id).toBe(first.id);expect(old.status).toBe('stale');expect(old.difference).toEqual(first.difference);
 const events=await inspectTenant(f.tenant,c=>c.query("SELECT payload FROM bm.outbox_events WHERE tenant_id=$1 AND event_type='pnc.reconciliation.completed.v1'",[f.tenant]));
 expect(events.rows).toHaveLength(4);for(const row of events.rows){expect(eventSchema(row.payload),JSON.stringify(eventSchema.errors)).toBe(true);expect(JSON.stringify(row.payload)).not.toMatch(/minor_units|notes|cashier/u);}
});
it('selects exact active attributed heads in [start,end), excludes Reg/Liquid/other location/cancellation and retains revisions',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db,{minor:'300'}),other=await reconciliationFixture(runtime,inspector,db);
 const a=await f.drop('100'),b=await f.drop('100',new Date(Date.parse(f.end)-1).toISOString());
 await f.drop('900',f.end);await f.drop('900',new Date(Date.parse(f.start)-1).toISOString());await f.drop('900',f.start,'Reg Safe');await f.drop('900',f.start,'Liquid Cash');await other.drop();
 let r=await run(f);expect(r.recorded_total).toEqual({currency:'USD',minor_units:'200'});expect(r.drop_revisions).toHaveLength(2);
 await db.correctSafeDrop(runtime,{...f.base,recordId:a.id,expectedVersion:1,occurredAt:f.start,category:'PNC Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'200'},idempotencyKey:randomUUID()});
 expect((await db.readPncComparison<Row>(runtime,{...f.base,kind:'run',recordId:String(r.id)})).status).toBe('stale');
 r=await run(f);expect(r.status).toBe('matched');expect(r.drop_revisions).toHaveLength(2);
 await db.cancelSafeDrop(runtime,{...f.base,recordId:b.id,expectedVersion:1,cancellationReason:'Synthetic cancellation',idempotencyKey:randomUUID()});
 r=await run(f);expect(r.recorded_total).toEqual({currency:'USD',minor_units:'200'});expect(r.drop_revisions).toHaveLength(1);
 await db.correctSafeDrop(runtime,{...f.base,recordId:a.id,expectedVersion:2,occurredAt:f.start,category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'200'},idempotencyKey:randomUUID()});
 expect((await run(f)).recorded_total).toEqual({currency:'USD',minor_units:'0'});
});
it('includes the exact end only in the next interval and invalidates both windows when an occurrence moves',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db,{minor:'100'}),moving=await f.drop('100');await f.drop('200',f.end);
 const candidate=await db.capturePncCandidate(runtime,{...f.base,evidenceId:await f.evidence(),evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic consecutive interval',idempotencyKey:randomUUID()});
 const revision=await db.resolvePncCandidate(runtime,{...f.base,candidateId:candidate.id,expectedVersion:candidate.version,fields:{...pncSyntheticFields,report_identifier:'SYNTHETIC-NEXT',starts_at:f.end,ends_at:new Date(Date.parse(f.end)+86400000).toISOString(),total:{currency:'USD',minor_units:'200'}},fieldEvidence:pncSyntheticRefs,idempotencyKey:randomUUID()});
 const nextReport=await db.postPncReport(runtime,{...f.base,candidateId:candidate.id,expectedVersion:revision.version,idempotencyKey:randomUUID()});
 const nextWindow=await db.readPncComparison<Row>(runtime,{...f.base,kind:'window',recordId:nextReport.window_id});
 const command={...f.command(nextReport),expected_window_config_version_id:String(nextWindow.config_version_id)};
 const next={...f,report:nextReport,command:()=>command};
 const before=await run(f),beforeNext=await run(next);expect(before.status).toBe('matched');expect(beforeNext.status).toBe('matched');
 await db.correctSafeDrop(runtime,{...f.base,recordId:moving.id,expectedVersion:1,occurredAt:f.end,category:'PNC Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'100'},idempotencyKey:randomUUID()});
 for(const old of [before,beforeNext])expect((await db.readPncComparison<Row>(runtime,{...f.base,kind:'run',recordId:String(old.id)})).status).toBe('stale');
 expect((await run(f)).difference).toEqual({currency:'USD',minor_units:'100'});expect((await run(next)).difference).toEqual({currency:'USD',minor_units:'-100'});
});
it.each([
 ['America/New_York','2026-03-08T03:00:00Z','2026-03-09T02:00:00Z',23,'22:00'],
 ['America/New_York','2026-11-01T02:00:00Z','2026-11-02T03:00:00Z',25,'22:00'],
 ['America/Chicago','2026-10-13T02:30:00Z','2026-10-14T02:30:00Z',24,'21:30']
])('resolves independent %s cutoff endpoints (%s) over DST',async(timezone,start,end,hours,cutoff)=>{
 const f=await reconciliationFixture(runtime,inspector,db,{timezone,start,end,cutoff});await f.drop();expect((Date.parse(String(f.window.ends_at))-Date.parse(String(f.window.starts_at)))/3600000).toBe(hours);expect((await run(f)).status).toBe('matched');
});
it('same-key canonical replay has one job/run/effect and changed payload conflicts; authority loss denies replay',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db);await f.drop();const input={...f.base,windowId:f.report.window_id,command:f.command(),idempotencyKey:randomUUID()};
 const a=await db.enqueuePncReconciliation(runtime,input);expect(await db.enqueuePncReconciliation(runtime,input)).toEqual(a);
 await expect(db.enqueuePncReconciliation(runtime,{...input,command:{...input.command,scope:'ALL_APPLICABLE',machine_id:null}})).rejects.toMatchObject({code:'BM409'});
 const claim=await db.claimPncReconciliation(worker);expect(claim.job_id).toBe(a.operation_id);const settled=await db.settlePncReconciliation(worker,claim);expect(settled.status).toBe('succeeded');expect(await db.settlePncReconciliation(worker,claim)).toEqual({status:'succeeded',result:settled.result});
 await runtime.query('DELETE FROM bm_auth.sessions WHERE id=$1',[f.sessionId]);await expect(db.enqueuePncReconciliation(runtime,input)).rejects.toMatchObject({code:'BM404'});
});
it('accepted job survives session deletion, while explicit durable invalidation denies protected publication',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db);await f.drop();await db.enqueuePncReconciliation(runtime,{...f.base,windowId:f.report.window_id,command:f.command(),idempotencyKey:randomUUID()});
 await runtime.query('DELETE FROM bm_auth.sessions WHERE id=$1',[f.sessionId]);expect((await db.settlePncReconciliation(worker,await db.claimPncReconciliation(worker))).status).toBe('succeeded');
 const denied=await reconciliationFixture(runtime,inspector,db);await db.enqueuePncReconciliation(runtime,{...denied.base,windowId:denied.report.window_id,command:denied.command(),idempotencyKey:randomUUID()});
 await db.revokeSession(runtime,denied.actor,denied.sessionToken);
 expect((await db.settlePncReconciliation(worker,await db.claimPncReconciliation(worker))).status).toBe('quarantined');
 const rows=await inspectTenant(denied.tenant,c=>c.query('SELECT * FROM bm.pnc_comparison_runs WHERE tenant_id=$1',[denied.tenant]));expect(rows.rows).toHaveLength(0);
});
it('mutation after accepted snapshot makes publication stale, and concurrent reruns serialize versions without economic effects',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db);await f.drop();const op=await db.enqueuePncReconciliation(runtime,{...f.base,windowId:f.report.window_id,command:f.command(),idempotencyKey:randomUUID()});
 await f.drop('1');expect((await db.settlePncReconciliation(worker,await db.claimPncReconciliation(worker))).status).toBe('succeeded');
 const status=await db.readPncComparison<Row>(runtime,{...f.base,kind:'status',recordId:op.operation_id});const r=await db.readPncComparison<Row>(runtime,{...f.base,kind:'run',recordId:String((status.result as Row).resource_id)});expect(r.status).toBe('stale');expect(r.recorded_total).toEqual({currency:'USD',minor_units:'260000'});
 const before=await inspectTenant(f.tenant,c=>c.query('SELECT to_jsonb(s) AS row FROM bm.safe_drop_revisions s WHERE tenant_id=$1 ORDER BY operation_revision_id',[f.tenant]));
 await Promise.all([1,2].map(()=>db.enqueuePncReconciliation(runtime,{...f.base,windowId:f.report.window_id,command:f.command(),idempotencyKey:randomUUID()})));
 const claims=await Promise.all([db.claimPncReconciliation(worker),db.claimPncReconciliation(worker)]);const outcomes=await Promise.all(claims.map(c=>db.settlePncReconciliation(worker,c)));expect(outcomes.map(r=>r.status)).toEqual(['succeeded','succeeded']);
 const history=await db.readPncComparison<{items:Row[]}>(runtime,{...f.base,kind:'history',recordId:f.report.window_id});expect(history.items.map(r=>r.version)).toEqual([1,2,3]);expect(history.items.filter(r=>r.status!=='stale')).toHaveLength(1);
 expect((await inspectTenant(f.tenant,c=>c.query('SELECT to_jsonb(s) AS row FROM bm.safe_drop_revisions s WHERE tenant_id=$1 ORDER BY operation_revision_id',[f.tenant]))).rows).toEqual(before.rows);
});
it('rejects foreign window/report/machine scope without effects and enforces runtime ACLs and forced RLS',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db),other=await reconciliationFixture(runtime,inspector,db);
 await expect(db.readPncComparison(runtime,{...f.base,kind:'window',recordId:other.report.window_id})).rejects.toMatchObject({code:'BM404'});
 await expect(db.enqueuePncReconciliation(runtime,{...f.base,windowId:f.report.window_id,command:f.command(other.report),idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM409'});
 await expect(db.enqueuePncReconciliation(runtime,{...f.base,windowId:f.report.window_id,command:{...f.command(),machine_id:other.machine},idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM422'});
 const acl=await inspector.query("SELECT c.relname,c.relforcerowsecurity,has_table_privilege('bm_app',c.oid,'SELECT,INSERT,UPDATE,DELETE') app,has_table_privilege('bm_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE') worker FROM pg_class c WHERE c.relnamespace='bm'::regnamespace AND c.relname IN('pnc_comparison_epochs','pnc_comparison_requests','pnc_comparison_runs','pnc_comparison_heads')");
 expect(acl.rows).toHaveLength(4);for(const r of acl.rows){expect(r.relforcerowsecurity).toBe(true);expect(r.app).toBe(false);expect(r.worker).toBe(false);}
});
it('equal totals cannot match after incompatible configuration; business-date-only changes preserve occurrence membership',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db);await f.drop();const first=await run(f);
 await inspectTenant(f.tenant,c=>c.query('UPDATE bm.locations SET business_day_cutoff=$3,version=version+1 WHERE tenant_id=$1 AND id=$2',[f.tenant,f.location,'01:00']));
 const same=await run(f);expect(same.recorded_total).toEqual(first.recorded_total);expect(same.status).toBe('matched');
 await inspectTenant(f.tenant,c=>c.query('UPDATE bm.location_pnc_reporting_policies SET cutoff_local_time=$3,version=version+1 WHERE tenant_id=$1 AND location_id=$2',[f.tenant,f.location,'21:30']));
 const invalid=await run(f);expect(invalid.status).toBe('needs_attention');expect(invalid.difference).toBe(null);expect(invalid.machine_total).toBe(null);expect(invalid.scope_results).toEqual([]);
});
it('locks genuine concurrent source replacement and publication; no obsolete match remains current',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db);await f.drop();await db.enqueuePncReconciliation(runtime,{...f.base,windowId:f.report.window_id,command:f.command(),idempotencyKey:randomUUID()});
 const candidate=await db.capturePncCandidate(runtime,{...f.base,evidenceId:await f.evidence(),evidenceVersion:1,shiftAssignmentId:null,overrideNote:'Synthetic concurrent replacement',replacesReportId:f.report.id,expectedReplacedVersion:f.report.version,idempotencyKey:randomUUID()});
 const reviewed=await db.resolvePncCandidate(runtime,{...f.base,candidateId:candidate.id,expectedVersion:candidate.version,fields:{report_identifier:'SYNTHETIC-REPORT',machine_identifier:'SYNTHETIC-SAFE',starts_at:f.start,ends_at:f.end,total:{currency:'USD',minor_units:'259999'},coverage_evidence:{claim:'ONE_MACHINE',source_machine_identifiers:['SYNTHETIC-SAFE'],source_statement:null}},fieldEvidence:[{field:'total',page:1},{field:'coverage_evidence',page:1}],idempotencyKey:randomUUID()});
 const claim=await db.claimPncReconciliation(worker),gate=await inspector.connect();
 await gate.query('BEGIN');await gate.query("SELECT pg_advisory_xact_lock(hashtextextended('pnc:'||$1,0))",[f.location]);
 const publication=db.settlePncReconciliation(worker,claim),replacement=db.postPncReport(runtime,{...f.base,candidateId:candidate.id,expectedVersion:reviewed.version,idempotencyKey:randomUUID()});
 try{
  let blocked=false;for(let n=0;n<100;n++){const r=await inspector.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted AND objid=(hashtextextended('pnc:'||$1,0)&4294967295)::oid",[f.location]);if(r.rows[0]?.n>=2){blocked=true;break;}}
  expect(blocked).toBe(true);await gate.query('COMMIT');const [settled,report]=await Promise.all([publication,replacement]);expect(settled.status).toBe('succeeded');
  const exact=await db.readPncComparison<Row>(runtime,{...f.base,kind:'run',recordId:settled.result?.resource_id});expect(exact.status).toBe('stale');expect(exact.machine_total).toEqual({currency:'USD',minor_units:'260000'});
  const rerun=await run(f,f.command(report));expect(rerun.status).toBe('mismatch');expect(rerun.difference).toEqual({currency:'USD',minor_units:'-1'});
 }finally{await gate.query('ROLLBACK');gate.release();await Promise.allSettled([publication,replacement]);}
});
it('assignment-based employee reads and delegated manager reruns recheck current action authority',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db);await f.drop();await run(f);
 for(const role of ['employee','manager'] as const){
  const actor=await db.provisionIdentity(runtime,{email:`bm019-${randomUUID()}@example.invalid`,name:'Synthetic comparison viewer',emailVerified:true});
  const membership=await db.addTenantMembership(runtime,{tenantId:f.tenant,actorUserId:f.actor,subjectUserId:actor,role,idempotencyKey:randomUUID()});
  await db.assignLocation(runtime,{tenantId:f.tenant,actorUserId:f.actor,membershipId:membership,locationId:f.location,role,activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
  const sessionId=randomUUID();await runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)",[sessionId,actor,randomUUID(),f.tenant]);
  const base={...f.base,sessionId};
  if(role==='manager'){
   const grant=await db.delegatePermission(runtime,{tenantId:f.tenant,actorUserId:f.actor,subjectMembershipId:membership,grant:{locationId:f.location,feature:'operations',actions:['view','approve'],fields:['operations.*'],canDelegate:false},idempotencyKey:randomUUID()});
   const op=await db.enqueuePncReconciliation(runtime,{...base,windowId:f.report.window_id,command:f.command(),idempotencyKey:randomUUID()});
   await db.revokePermission(runtime,{tenantId:f.tenant,actorUserId:f.actor,grantId:grant,expectedVersion:1,idempotencyKey:randomUUID()});
   expect((await db.settlePncReconciliation(worker,await db.claimPncReconciliation(worker))).status).toBe('quarantined');
   await expect(db.readPncComparison(runtime,{...base,kind:'status',recordId:op.operation_id})).rejects.toMatchObject({code:'BM404'});
  }else{
   const view=await db.readPncComparison<Row>(runtime,{...base,kind:'overview',recordId:f.report.window_id});expect(view.can_rerun).toBe(false);
   await expect(db.enqueuePncReconciliation(runtime,{...base,windowId:f.report.window_id,command:f.command(),idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM404'});
  }
 }
});
it('serializes a genuine Safe Drop correction racing publication and retains the captured economic inputs',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db),drop=await f.drop();
 await db.enqueuePncReconciliation(runtime,{...f.base,windowId:f.report.window_id,command:f.command(),idempotencyKey:randomUUID()});
 const claim=await db.claimPncReconciliation(worker),gate=await inspector.connect();
 await gate.query('BEGIN');await gate.query("SELECT pg_advisory_xact_lock(hashtextextended('pnc:'||$1,0))",[f.location]);
 const publication=db.settlePncReconciliation(worker,claim),correction=db.correctSafeDrop(runtime,{...f.base,recordId:drop.id,expectedVersion:1,occurredAt:f.start,category:'PNC Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'260001'},idempotencyKey:randomUUID()});
 try{
  let blocked=false;for(let n=0;n<100;n++){const r=await inspector.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted AND objid=(hashtextextended('pnc:'||$1,0)&4294967295)::oid",[f.location]);if(r.rows[0]?.n>=2){blocked=true;break;}}
  expect(blocked).toBe(true);await gate.query('COMMIT');const [settled,changed]=await Promise.all([publication,correction]);expect(settled.status).toBe('succeeded');expect(changed.safeDrop.version).toBe(2);
  const exact=await db.readPncComparison<Row>(runtime,{...f.base,kind:'run',recordId:settled.result?.resource_id});expect(exact.status).toBe('stale');expect(exact.recorded_total).toEqual({currency:'USD',minor_units:'260000'});
  expect((await run(f)).difference).toEqual({currency:'USD',minor_units:'-1'});
 }finally{await gate.query('ROLLBACK');gate.release();await Promise.allSettled([publication,correction]);}
});
it('READ_ONLY support cannot rerun and an administrator without an approved grant has no comparison access',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db);await f.drop();await run(f);
 const actor=await db.provisionIdentity(runtime,{email:`bm019-admin-${randomUUID()}@example.invalid`,name:'Synthetic support',emailVerified:true});
 await runtime.query("INSERT INTO bm_auth.platform_administrators(user_id,status) VALUES($1,'active')",[actor]);
 const sessionId=randomUUID();await runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp())",[sessionId,actor,randomUUID()]);
 await expect(db.readPncComparison(runtime,{...f.base,sessionId,kind:'window',recordId:f.report.window_id})).rejects.toMatchObject({code:'BM404'});
 const startsAt=new Date(Date.now()-1000).toISOString(),endsAt=new Date(Date.now()+3600000).toISOString();
 const scope={recordTypes:['operations'] as const,mode:'READ_ONLY' as const,actions:['view'] as const,fields:['operations.*'],startsAt,endsAt};
 const request=await db.requestSupportGrant(runtime,{sessionId,administratorId:actor,locationIds:[f.location],...scope,idempotencyKey:randomUUID()});
 const grant=await db.approveOrExtendSupportGrant(runtime,{sessionId:f.sessionId,grantId:request.id,expectedVersion:request.version,...scope,idempotencyKey:randomUUID()});
 await runtime.query('UPDATE bm_auth.sessions SET selected_tenant_id=$2,selected_support_grant_id=$3 WHERE id=$1',[sessionId,f.tenant,grant.id]);
 const base={...f.base,sessionId,supportGrantId:grant.id};expect((await db.readPncComparison<Row>(runtime,{...base,kind:'overview',recordId:f.report.window_id})).can_rerun).toBe(false);
 await expect(db.enqueuePncReconciliation(runtime,{...base,windowId:f.report.window_id,command:f.command(),idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM404'});
 await db.revokeSupportGrant(runtime,{sessionId:f.sessionId,grantId:grant.id,expectedVersion:grant.version,idempotencyKey:randomUUID()});
 await expect(db.readPncComparison(runtime,{...base,kind:'run',recordId:String((await db.readPncComparison<Row>(runtime,{...f.base,kind:'current',recordId:f.report.window_id})).id)})).rejects.toMatchObject({code:'BM404'});
});
it('naturally plans attributed interval selection/current/history and traverses every retained run deterministically',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db);const seedDrop=await f.drop();
 // Adverse interval distribution: many same-safe rows outside the target window.
 await inspectTenant(f.tenant,async c=>{
  await c.query("CREATE TEMP TABLE bm019_plan_ids ON COMMIT DROP AS SELECT n,gen_random_uuid() AS record_id,gen_random_uuid() AS revision_id,gen_random_uuid() AS event_id FROM generate_series(1,3000) n");
  await c.query('GRANT SELECT ON bm019_plan_ids TO bm_queue_executor; SET LOCAL ROLE bm_queue_executor');
  for(let first=1;first<=3000;first+=500){
   const values=[f.tenant,seedDrop.id,first,first+499];
   await c.query("INSERT INTO bm.economic_events SELECT (jsonb_populate_record(NULL::bm.economic_events,to_jsonb(t)||jsonb_build_object('id',i.event_id,'occurred_at',t.occurred_at-interval '1 hour'))).* FROM bm019_plan_ids i CROSS JOIN bm.operation_records h JOIN bm.economic_events t ON t.tenant_id=h.tenant_id AND t.id=h.economic_event_id WHERE h.tenant_id=$1 AND h.id=$2 AND i.n BETWEEN $3 AND $4",values);
   await c.query("INSERT INTO bm.operation_records SELECT (jsonb_populate_record(NULL::bm.operation_records,to_jsonb(t)||jsonb_build_object('id',i.record_id,'economic_event_id',i.event_id,'current_revision_id',i.revision_id))).* FROM bm019_plan_ids i CROSS JOIN bm.operation_records t WHERE t.tenant_id=$1 AND t.id=$2 AND i.n BETWEEN $3 AND $4",values);
   await c.query("INSERT INTO bm.operation_record_revisions SELECT (jsonb_populate_record(NULL::bm.operation_record_revisions,to_jsonb(t)||jsonb_build_object('id',i.revision_id,'operation_record_id',i.record_id,'command_id',gen_random_uuid(),'occurred_at',t.occurred_at-interval '1 hour'))).* FROM bm019_plan_ids i CROSS JOIN bm.operation_record_revisions t WHERE t.tenant_id=$1 AND t.operation_record_id=$2 AND i.n BETWEEN $3 AND $4",values);
   await c.query("INSERT INTO bm.safe_drop_revisions SELECT (jsonb_populate_record(NULL::bm.safe_drop_revisions,to_jsonb(t)||jsonb_build_object('operation_revision_id',i.revision_id,'operation_record_id',i.record_id,'occurred_at',t.occurred_at-interval '1 hour'))).* FROM bm019_plan_ids i CROSS JOIN bm.safe_drop_revisions t WHERE t.tenant_id=$1 AND t.operation_record_id=$2 AND i.n BETWEEN $3 AND $4",values);
  }
 });
 const ids:string[]=[];for(let n=0;n<12;n++)ids.push(String((await run(f)).id));
 const plans=await inspectTenant(f.tenant,async c=>{
  await c.query('ANALYZE bm.safe_drop_revisions; ANALYZE bm.operation_records; ANALYZE bm.pnc_comparison_runs; ANALYZE bm.pnc_comparison_heads');
  const interval=await c.query("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT s.* FROM bm.safe_drop_revisions s JOIN bm.operation_records h ON h.tenant_id=s.tenant_id AND h.id=s.operation_record_id AND h.current_revision_id=s.operation_revision_id AND h.current_state='active' WHERE s.tenant_id=$1 AND s.location_id=$2 AND s.pnc_machine_id=$3 AND s.category='PNC Safe' AND s.occurred_at >= $4 AND s.occurred_at < $5",[f.tenant,f.location,f.machine,f.start,f.end]);
  const current=await c.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT r.* FROM bm.pnc_comparison_heads h JOIN bm.pnc_comparison_runs r ON r.tenant_id=h.tenant_id AND r.id=h.run_id WHERE h.tenant_id=$1 AND h.window_id=$2',[f.tenant,f.report.window_id]);
  const history=await c.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT id,version FROM bm.pnc_comparison_runs WHERE tenant_id=$1 AND window_id=$2 AND version>5 ORDER BY version LIMIT 4',[f.tenant,f.report.window_id]);
  return{interval:interval.rows,current:current.rows,history:history.rows};
 });
 writeQueryPlanEvidence({ticket:'BM-019',distribution:{outside:3000,inside:1,runs:12},plans});
 const intervalDocument=plans.interval[0]?.['QUERY PLAN'] as {Plan:Row}[];
 const intervalNodes:Row[]=[];
 const visit=(node:Row)=>{intervalNodes.push(node);for(const child of (node.Plans??[]) as Row[])visit(child);};visit(intervalDocument[0].Plan);
 const scans=intervalNodes.filter(n=>n['Relation Name']==='safe_drop_revisions');
 expect(scans).toHaveLength(1);expect(['Index Scan','Index Only Scan']).toContain(scans[0]['Node Type']);
 for(const predicate of ['tenant_id','location_id','pnc_machine_id','occurred_at >=','occurred_at <'])expect(String(scans[0]['Index Cond'])).toContain(predicate);
 expect(scans[0]['Actual Rows']).toBe(1);expect(scans[0]['Rows Removed by Filter']??0).toBe(0);
 const seen:string[]=[];let afterVersion:number|undefined,asOf:string|undefined,authority:string|undefined;
 do{const page=await db.readPncComparison<{items:Row[];next_version:number|null;as_of:string;authority:string}>(runtime,{...f.base,kind:'history',recordId:f.report.window_id,limit:3,...(afterVersion?{afterVersion,asOf:asOf as string,authority:authority as string}:{})});seen.push(...page.items.map(r=>String(r.id)));afterVersion=page.next_version??undefined;asOf=page.as_of;authority=page.authority;}while(afterVersion);
 expect(seen).toEqual(ids);expect(new Set(seen).size).toBe(ids.length);
});
it('naturally plans and completely traverses 3000 retained synthetic run snapshots without planner overrides',async()=>{
 const f=await reconciliationFixture(runtime,inspector,db);await f.drop();const seed=await run(f);
 const expected=await inspectTenant(f.tenant,async c=>{
  await c.query('CREATE TEMP TABLE bm019_run_ids ON COMMIT DROP AS SELECT n,gen_random_uuid() AS id,gen_random_uuid() AS request_id FROM generate_series(2,3001) n');
  await c.query('GRANT SELECT ON bm019_run_ids TO bm_queue_executor; SET LOCAL ROLE bm_queue_executor');
  for(let first=2;first<=3001;first+=500){
   await c.query("INSERT INTO bm.pnc_comparison_requests SELECT (jsonb_populate_record(NULL::bm.pnc_comparison_requests,to_jsonb(q)||jsonb_build_object('id',i.request_id))).* FROM bm019_run_ids i CROSS JOIN bm.pnc_comparison_runs r JOIN bm.pnc_comparison_requests q ON q.tenant_id=r.tenant_id AND q.id=r.request_id WHERE r.tenant_id=$1 AND r.id=$2 AND i.n BETWEEN $3 AND $4",[f.tenant,seed.id,first,first+499]);
   await c.query("INSERT INTO bm.pnc_comparison_runs SELECT r.tenant_id,i.id,r.location_id,r.window_id,i.request_id,i.n,r.id,r.result||jsonb_build_object('id',i.id,'version',i.n,'supersedes_id',r.id),clock_timestamp() FROM bm019_run_ids i CROSS JOIN bm.pnc_comparison_runs r WHERE r.tenant_id=$1 AND r.id=$2 AND i.n BETWEEN $3 AND $4",[f.tenant,seed.id,first,first+499]);
  }
  await c.query('UPDATE bm.pnc_comparison_heads SET run_id=(SELECT id FROM bm019_run_ids ORDER BY n DESC LIMIT 1) WHERE tenant_id=$1 AND window_id=$2',[f.tenant,f.report.window_id]);
  return [String(seed.id),...(await c.query('SELECT id FROM bm019_run_ids ORDER BY n')).rows.map(r=>String(r.id))];
 });
 await inspector.query('ANALYZE bm.pnc_comparison_runs; ANALYZE bm.pnc_comparison_heads');
 const plans=await inspectTenant(f.tenant,async c=>{
  await c.query('SET LOCAL ROLE bm_queue_executor');
  return{
   current:(await c.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT r.* FROM bm.pnc_comparison_heads h JOIN bm.pnc_comparison_runs r ON r.tenant_id=h.tenant_id AND r.id=h.run_id WHERE h.tenant_id=$1 AND h.window_id=$2',[f.tenant,f.report.window_id])).rows,
   historyFirst:(await c.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT id,version FROM bm.pnc_comparison_runs WHERE tenant_id=$1 AND window_id=$2 AND version>0 ORDER BY version LIMIT 101',[f.tenant,f.report.window_id])).rows,
   historyLater:(await c.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT id,version FROM bm.pnc_comparison_runs WHERE tenant_id=$1 AND window_id=$2 AND version>2900 ORDER BY version LIMIT 101',[f.tenant,f.report.window_id])).rows
  };
 });
 writeQueryPlanEvidence({ticket:'BM-019',distribution:{retained_snapshots:3001},fixture:'One real completed run plus 3000 constraint-enforced synthetic history snapshots; volume data is not execution/queue evidence.',plans});
 expect(JSON.stringify(plans.current)).toContain('pnc_comparison_runs_pkey');
 for(const key of ['historyFirst','historyLater'] as const){
  const document=plans[key][0]?.['QUERY PLAN'] as {Plan:Row}[];
  const top=document[0].Plan;expect(top['Node Type']).toBe('Limit');
  const scan=(top.Plans as Row[])[0];expect(['Index Scan','Index Only Scan']).toContain(scan['Node Type']);
  expect(scan['Relation Name']).toBe('pnc_comparison_runs');
  for(const predicate of ['tenant_id','window_id','version >'])expect(String(scan['Index Cond'])).toContain(predicate);
  expect(Number(scan['Actual Rows'])).toBeLessThanOrEqual(101);expect(scan['Rows Removed by Filter']??0).toBe(0);
 }
 const seen:string[]=[];let cursor:{afterVersion:number;asOf:string;authority:string}|undefined;
 do{const p=await db.readPncComparison<{items:Row[];next_version:number|null;as_of:string;authority:string}>(runtime,{...f.base,kind:'history',recordId:f.report.window_id,limit:100,...cursor});seen.push(...p.items.map(r=>String(r.id)));cursor=p.next_version?{afterVersion:p.next_version,asOf:p.as_of,authority:p.authority}:undefined;}while(cursor);
 expect(seen).toEqual(expected);expect(new Set(seen).size).toBe(3001);
});

// Post-#240 audit CP20 (migration 219): the legacy comparison's mismatch notice leaves Needs action once the window is
// compared again and matches.
it('CP20 a legacy comparison mismatch notice is done once the window matches again', async () => {
 const f = await reconciliationFixture(runtime, inspector, db);
 await f.drop();
 expect((await run(f)).status).toBe('matched');
 const extra = await f.drop('100');
 const mismatch = await run(f); expect(mismatch.status).toBe('mismatch');
 while ((await db.processOneNotificationEvent(worker)).status !== 'idle') { /* deliver */ }
 const done = () => inspectTenant(f.tenant, async (c) => (await c.query<{ done: boolean }>(
  "SELECT bm.notification_done(n) AS done FROM bm.notification_inbox n WHERE n.tenant_id=$1 AND n.kind='pnc_issue' AND n.target_id=$2", [f.tenant, mismatch.id])).rows.map((r) => r.done));
 const before = await done();
 expect(before.length).toBeGreaterThan(0);
 expect(before.every((value) => value === false)).toBe(true);
 await db.cancelSafeDrop(runtime, { ...f.base, recordId: extra.id, expectedVersion: extra.version, cancellationReason: 'Entered twice', idempotencyKey: randomUUID() });
 const matched = await run(f); expect(matched.status).toBe('matched');
 expect((await done()).every((value) => value === true)).toBe(true);
 // Post-#252 audit CP20 (migration 230): done follows the PNC page's own reading of the comparison. A counted drop
 // changes after the match: the comparison is out of date (stale), so the notice needs action again; compared again
 // and matching, it is done again.
 const projected = async () => inspectTenant(f.tenant, async (c) => (await c.query<{ s: string }>(
  "SELECT bm.pnc_comparison_project(r.tenant_id, r.location_id, r.id)->>'status' AS s FROM bm.pnc_comparison_runs r WHERE r.tenant_id=$1 AND r.id=$2", [f.tenant, matched.id])).rows[0]?.s);
 const late = await f.drop('5');
 expect(await projected()).toBe('stale');
 expect((await done()).every((value) => value === false)).toBe(true);
 await db.cancelSafeDrop(runtime, { ...f.base, recordId: late.id, expectedVersion: late.version, cancellationReason: 'Wrong station', idempotencyKey: randomUUID() });
 expect((await run(f)).status).toBe('matched');
 expect((await done()).every((value) => value === true)).toBe(true);
});
