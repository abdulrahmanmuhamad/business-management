import {randomUUID,createHash} from 'node:crypto';
import {existsSync,readFileSync,readdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {expect,it} from 'vitest';
import * as db from '@bm/database';
import {migrationFixture} from '../support/settings-migration-fixture.js';
import {createPosMigrationTenant,createPosMigrationEvidence} from '../support/pos-migration-fixture.js';
import {createOwnedDatabasePool,endOwnedDatabasePool} from '../support/owned-database-pool.js';
import {required} from '../support/required-value.js';
import {writeTestEvidence} from '../support/test-evidence.js';
if(existsSync('.env'))process.loadEnvFile('.env');
interface Day {calendar:Record<string,unknown>;payouts:{payroll:{minor_units:string}};safe_drops:{total:{minor_units:string}};ebt:{expected_shifts:number;missing_shifts:number}}
interface Page {items:Day[];[key:string]:unknown}
const head='090_bm027_authorized_calendar_metadata.sql';
async function subject(pool:db.DatabasePool,f:Awaited<ReturnType<typeof createPosMigrationTenant>>,role:'manager'|'employee'){
 const user=await db.provisionIdentity(pool,{email:randomUUID()+'@example.invalid',name:'Synthetic R2 '+role,emailVerified:true});
 const member=await db.addTenantMembership(pool,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectUserId:user,role,idempotencyKey:randomUUID()});
 const assignment=await db.assignLocation(pool,{tenantId:f.tenantId,actorUserId:f.owner.userId,membershipId:member,locationId:f.locations[0],role,activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
 const sid=randomUUID();await pool.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)",[sid,user,randomUUID(),f.tenantId]);
 if(role==='manager')for(const feature of ['operations','financial_reports'])await db.delegatePermission(pool,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:member,grant:{locationId:f.locations[0],feature,actions:['view'],fields:[feature==='financial_reports'?'reports.*':'operations.*'],canDelegate:false},idempotencyKey:randomUUID()});
 return {sid,member,assignment};
}
function workerPool(pool:db.DatabasePool){
 const url=new URL(process.env.TEST_WORKER_DATABASE_URL??'');url.pathname=new URL((pool.options as {connectionString:string}).connectionString).pathname;return createOwnedDatabasePool(url.toString());
}
async function publish(pool:db.DatabasePool,worker:db.DatabasePool,sid:string,loc:string,date='2026-01-01'){
 const receipt=await db.requestOperationalReport(pool,{sessionId:sid,command:{location_ids:[loc],period:'daily',from_date:date,through_date:date,format:'json'},idempotencyKey:randomUUID()});
 // Other series may have authorized dirt; drain normally, never forge job state.
 let status;for(let n=0;n<20;n++){
  status=await db.readOperationalReport<{state:string;report_id:string}>(pool,{sessionId:sid,kind:'status',id:receipt.operation_id});
  if(status.state==='available')break;expect(await db.processOneOperationalReport(worker)).toMatchObject({status:'succeeded'});
 }
 expect(status?.state).toBe('available');const id=required(status).report_id;
 const read=(kind:'report'|'rows'|'inputs')=>db.readOperationalReport<Record<string,unknown>>(pool,{sessionId:sid,kind,id});
 return {id,operation:receipt.operation_id,detail:await read('report'),rows:await db.readOperationalReport<Page>(pool,{sessionId:sid,kind:'rows',id}),inputs:await db.readOperationalReport<{items:unknown[]}>(pool,{sessionId:sid,kind:'inputs',id})};
}
it('090 preserves populated 089 history, rolls back faults, replays and uniformly quarantines legacy restricted snapshots',async()=>{
 const f=await migrationFixture(head);expect(f.run().status).toBe(0);const wp=workerPool(f.runtime);
 try{
  const t=await createPosMigrationTenant(f.runtime,'Synthetic R2 upgrade'),loc=t.locations[0],manager=await subject(f.runtime,t,'manager'),employee=await subject(f.runtime,t,'employee');
  await f.owner.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01' WHERE tenant_id=$1 AND id=$2",[t.tenantId,employee.member]);
  const empty=await publish(f.runtime,wp,manager.sid,loc);
  const payout=await db.createPayout(f.runtime,{sessionId:t.owner.sessionId,locationId:loc,occurredAt:'2026-01-01T12:00:00Z',method:'Cash',purpose:'Payroll',paySubjectId:employee.assignment,amount:{currency:'USD',minorUnits:'777'},idempotencyKey:randomUUID()});
  await db.cancelPayout(f.runtime,{sessionId:t.owner.sessionId,locationId:loc,recordId:payout.id,expectedVersion:1,cancellationReason:'Synthetic hidden cancellation',idempotencyKey:randomUUID()});
  const hidden=await publish(f.runtime,wp,manager.sid,loc),full=await publish(f.runtime,wp,t.owner.sessionId,loc);
  expect(empty.rows.items[0].calendar.persisted).toBe(false);expect(hidden.rows.items[0].calendar.persisted).toBe(true);
  expect(hidden.rows.items).toEqual(empty.rows.items.map((r:Day)=>({...r,calendar:{...r.calendar,persisted:true}})));
  for(let n=0;n<500;n++){if((await db.processOneNotificationEvent(wp)).status==='idle')break;if(n===499)throw Error('Notification backlog did not converge');}
  const before=await f.fingerprint(),aclSql="SELECT oid,proowner,proacl,proconfig FROM pg_proc WHERE oid IN ('bm.reporting_day(uuid,uuid,uuid,date,jsonb)'::regprocedure,'bm.reporting_read(uuid,uuid,text,uuid,bigint,integer)'::regprocedure,'bm.notification_allowed(bm.notification_inbox)'::regprocedure) ORDER BY oid",acl=(await f.owner.query(aclSql)).rows;
  f.add(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);expect((await f.owner.query(aclSql)).rows).toEqual(acl);
  f.add();expect(f.run().status).toBe(0);const after=await f.fingerprint();
  for(const [table,rows]of Object.entries(before)){
   if(table==='"bm_migrations"."applied"')continue;
   const actual=after[table];
   if(table==='"bm"."reporting_revisions"')expect((actual as {row:Record<string,unknown>}[]).map((x)=>{const {metadata_policy_version,...row}=x.row;expect(metadata_policy_version).toBe(1);return {row};})).toEqual(rows);
   else expect(actual).toEqual(rows);
  }
  expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);
  for(const report of [empty,hidden])for(const sid of [manager.sid,t.owner.sessionId])for(const kind of ['report','rows','inputs','status'] as const)await expect(db.readOperationalReport(f.runtime,{sessionId:sid,kind,id:kind==='status'?report.operation:report.id})).rejects.toMatchObject({code:'BM404',message:'Report unavailable'});
  for(const kind of ['report','rows','inputs'] as const)expect(await db.readOperationalReport(f.runtime,{sessionId:t.owner.sessionId,kind,id:full.id})).toEqual(kind==='report'?full.detail:kind==='rows'?full.rows:full.inputs);
  const legacyNotices=(await f.owner.query("SELECT target_id,bm.notification_allowed(n) allowed FROM bm.notification_inbox n WHERE tenant_id=$1 AND kind='report_revision' ORDER BY target_id",[t.tenantId])).rows;
  expect(legacyNotices.filter(n=>[empty.id,hidden.id].includes(n.target_id)).length).toBeGreaterThan(0);expect(legacyNotices.filter(n=>[empty.id,hidden.id].includes(n.target_id)).every(n=>n.allowed===false)).toBe(true);expect(legacyNotices.some(n=>n.target_id===full.id&&n.allowed===true)).toBe(true);
  const repaired=await publish(f.runtime,wp,manager.sid,loc);expect(repaired.rows.items).toEqual(empty.rows.items);expect(repaired.inputs.items).toEqual(empty.inputs.items);expect(repaired.detail.summary).toEqual(empty.detail.summary);
  const security=(await f.owner.query("SELECT p.proname,r.rolname,p.prosecdef,p.proconfig,has_function_privilege('bm_app',p.oid,'EXECUTE') app,has_function_privilege('bm_worker',p.oid,'EXECUTE') worker FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner WHERE p.pronamespace='bm'::regnamespace AND p.proname IN('reporting_calendar_context','reporting_day','reporting_read','notification_allowed') ORDER BY p.proname")).rows;
  for(const fn of security){expect(fn).toMatchObject({rolname:'bm_queue_executor',prosecdef:true,proconfig:['search_path=pg_catalog'],worker:false});expect(fn.app).toBe(fn.proname==='reporting_read');}
  await expect(db.withApplicationTransaction(f.runtime,c=>c.query('SELECT bm.reporting_calendar_context($1,$2,$3,false)',[t.tenantId,loc,'2026-01-01']))).rejects.toMatchObject({code:'42501'});
  await expect(db.withWorkerTransaction(wp,c=>c.query('SELECT * FROM bm.reporting_revisions'))).rejects.toMatchObject({code:'42501'});
  writeTestEvidence('r2-upgrade.json',{empty,hidden,full,repaired,security,legacyNotices,fault:{status:fault.status,stderr:fault.stderr},preservedTables:Object.keys(before),migrationSha256:createHash('sha256').update(readFileSync('packages/database/migrations/'+head)).digest('hex')});
 }finally{await endOwnedDatabasePool(wp);}
});
it('090 clean apply/replay and paired calendar settings preserve authorized historical DST and source facts',async()=>{
 const f=await migrationFixture(head);f.add();expect(f.run().status).toBe(0);const before=await f.fingerprint();expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(before);const wp=workerPool(f.runtime);
 try{
  const t=await createPosMigrationTenant(f.runtime,'Synthetic R2 calendars'),loc=t.locations[0],manager=await subject(f.runtime,t,'manager'),employee=await subject(f.runtime,t,'employee');
  await f.owner.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01' WHERE tenant_id=$1 AND id=$2",[t.tenantId,employee.member]);
  const initial=await db.getLocationSettings(f.runtime,{sessionId:t.owner.sessionId,locationId:loc});
  await db.updateLocationSettings(f.runtime,{sessionId:t.owner.sessionId,locationId:loc,command:{expected_version:initial.version,timezone:'America/New_York'},idempotencyKey:randomUUID()});
  await db.configureEbt(f.runtime,{sessionId:t.owner.sessionId,locationId:loc,enabled:true,expectedVersion:0,idempotencyKey:randomUUID()});
  const draft=await db.createScheduleVersion(f.runtime,{sessionId:t.owner.sessionId,locationId:loc,label:'Synthetic public DST roster',idempotencyKey:randomUUID()});
  await db.publishScheduleVersion(f.runtime,{sessionId:t.owner.sessionId,scheduleVersionId:draft.scheduleVersionId,expectedScheduleVersion:draft.version,assignments:[{employeeLocationId:employee.assignment,localDate:'2026-03-08',localStartAt:'2026-03-08T08:00:00',localEndAt:'2026-03-08T09:00:00',resolvedStartAt:'2026-03-08T12:00:00Z',resolvedEndAt:'2026-03-08T13:00:00Z',startUtcOffsetSeconds:-14400,endUtcOffsetSeconds:-14400,responsibilities:['operations'],overlapApproved:false}],idempotencyKey:randomUUID()});
  const baseline=await publish(f.runtime,wp,manager.sid,loc,'2026-03-08');
  expect(baseline.rows.items[0].ebt).toMatchObject({expected_shifts:1,missing_shifts:1});
  const payout=await db.createPayout(f.runtime,{sessionId:t.owner.sessionId,locationId:loc,occurredAt:'2026-03-08T12:00:00Z',method:'Cash',purpose:'Payroll',paySubjectId:employee.assignment,amount:{currency:'USD',minorUnits:'100'},idempotencyKey:randomUUID()});
  const hidden=await publish(f.runtime,wp,manager.sid,loc,'2026-03-08');expect(hidden.rows.items).toEqual(baseline.rows.items);
  const settings=await db.getLocationSettings(f.runtime,{sessionId:t.owner.sessionId,locationId:loc});
  await db.updateLocationSettings(f.runtime,{sessionId:t.owner.sessionId,locationId:loc,command:{expected_version:settings.version,business_day_cutoff:'22:00'},idempotencyKey:randomUUID()});
  const current=await publish(f.runtime,wp,manager.sid,loc,'2026-03-08'),full=await publish(f.runtime,wp,t.owner.sessionId,loc,'2026-03-08');
  expect(current.rows.items[0].calendar).toMatchObject({timezone:'America/New_York',cutoff:'22:00',persisted:false,starts_at:'2026-03-09T02:00:00+00:00',ends_at:'2026-03-10T02:00:00+00:00'});
  expect(current.rows.items[0].ebt).toMatchObject({expected_shifts:0,missing_shifts:0});expect(full.rows.items[0].ebt).toMatchObject({expected_shifts:1,missing_shifts:1});
  expect(full.rows.items[0].calendar).toEqual({...baseline.rows.items[0].calendar,persisted:true});expect(full.rows.items[0].payouts.payroll.minor_units).toBe('100');
  // A genuine public movement attaches this day to the retained calendar, even
  // though today's settings differ; the exact source amount is never relabeled.
  await db.createSafeDrop(f.runtime,{sessionId:t.owner.sessionId,locationId:loc,occurredAt:'2026-03-08T13:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'9007199254740993'},idempotencyKey:randomUUID()});
  const anchored=await publish(f.runtime,wp,manager.sid,loc,'2026-03-08');expect(anchored.rows.items[0].calendar).toEqual(full.rows.items[0].calendar);expect(anchored.rows.items[0].safe_drops.total.minor_units).toBe('9007199254740993');
  expect((await db.readOperationalReport<Page>(f.runtime,{sessionId:manager.sid,kind:'rows',id:current.id})).items).toEqual(current.rows.items);
  expect((await f.owner.query('SELECT count(*)::int n FROM bm.payout_revisions WHERE operation_record_id=$1',[payout.id])).rows[0]?.n).toBe(1);
  writeTestEvidence('r2-calendars.json',{baseline,hidden,current,full,anchored,days:(await f.owner.query('SELECT * FROM bm.business_days WHERE tenant_id=$1',[t.tenantId])).rows});
 }finally{await endOwnedDatabasePool(wp);}
});
it('preserves migration bytes 001–089 against the exact R2 parent',()=>{
 const files=readdirSync('packages/database/migrations').filter(x=>x<head).sort(),hashes:Record<string,string>={};expect(files).toHaveLength(89);
 const blobs=execFileSync('git',['cat-file','--batch'],{input:files.map(file=>`cd89fc5d7678fe22f82b2de7e438f2b841d04ed9:packages/database/migrations/${file}`).join('\n')+'\n',maxBuffer:20_000_000});
 let offset=0;for(const file of files){const end=blobs.indexOf(10,offset),size=Number(blobs.subarray(offset,end).toString().split(' ')[2]),blob=blobs.subarray(end+1,end+1+size);expect(readFileSync('packages/database/migrations/'+file)).toEqual(blob);hashes[file]=createHash('sha256').update(blob).digest('hex');offset=end+size+2;}
 writeTestEvidence('r2-protected-migrations.json',hashes);
});

it('retains the authorized POS receipt calendar without sales or Payroll authority after public settings change',async()=>{
 const f=await migrationFixture(head);f.add();expect(f.run().status).toBe(0);const wp=workerPool(f.runtime);
 try{
  const t=await createPosMigrationTenant(f.runtime,'Synthetic R2 POS'),loc=t.locations[0],manager=await subject(f.runtime,t,'manager');
  const evidence=await createPosMigrationEvidence(f.owner,t,loc);
  await db.submitPosReport(f.runtime,{sessionId:t.owner.sessionId,locationId:loc,business_date:'2026-01-01',shift_assignment_id:null,evidence_id:evidence,evidence_version:1,override_note:'Synthetic authorized POS',idempotencyKey:randomUUID()});
  const before=await publish(f.runtime,wp,manager.sid,loc);expect(before.rows.items[0].calendar.persisted).toBe(true);
  const settings=await db.getLocationSettings(f.runtime,{sessionId:t.owner.sessionId,locationId:loc});
  await db.updateLocationSettings(f.runtime,{sessionId:t.owner.sessionId,locationId:loc,command:{expected_version:settings.version,business_day_cutoff:'22:00'},idempotencyKey:randomUUID()});
  const after=await publish(f.runtime,wp,manager.sid,loc);expect(after.rows.items).toEqual(before.rows.items);expect(after.inputs.items).toEqual(before.inputs.items);expect(after.detail.summary).toEqual(before.detail.summary);
  writeTestEvidence('r2-pos-calendar.json',{before,after});
 }finally{await endOwnedDatabasePool(wp);}
});

it('reads publication status from one snapshot and never pairs available with a missing report identity',async()=>{
 const f=await migrationFixture(head);f.add();expect(f.run().status).toBe(0);const wp=workerPool(f.runtime),gate=await f.owner.connect(),key=827090;
 try{
  // A private test-only barrier stops the reader after it has read the request.
  // The real worker skips the barrier and commits its atomic publication.
  await f.owner.query(`GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
   ALTER FUNCTION bm.reporting_check(bm.reporting_series,uuid,uuid) RENAME TO r2_reporting_check_unpaused;
   CREATE FUNCTION bm.reporting_check(s bm.reporting_series,sid uuid,gid uuid) RETURNS void
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$ BEGIN
    IF current_setting('role',true)='bm_app' THEN PERFORM pg_advisory_xact_lock(${key}); END IF;
    PERFORM bm.r2_reporting_check_unpaused(s,sid,gid);
   END $$;
   ALTER FUNCTION bm.reporting_check(bm.reporting_series,uuid,uuid) OWNER TO bm_queue_executor;
   REVOKE ALL ON FUNCTION bm.reporting_check(bm.reporting_series,uuid,uuid) FROM PUBLIC,bm_app,bm_worker;
   REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor`);
  const t=await createPosMigrationTenant(f.runtime,'Synthetic R2 status'),results=[];
  for(const legacy of [true,false]){
   const receipt=await db.requestOperationalReport(f.runtime,{sessionId:t.owner.sessionId,command:{location_ids:[t.locations[0]],period:'daily',from_date:legacy?'2026-01-01':'2026-01-02',through_date:legacy?'2026-01-01':'2026-01-02',format:'json'},idempotencyKey:randomUUID()});
   const claim=await db.claimOperationalReport(wp);expect(claim.job_id).toBe(receipt.operation_id);
   await gate.query('BEGIN');await gate.query('SELECT pg_advisory_xact_lock($1)',[key]);
   const pending=legacy?db.withApplicationTransaction(f.runtime,async c=>(await c.query("SELECT bm.reporting_read($1,NULL,'status',$2,0,50) result",[t.owner.sessionId,receipt.operation_id])).rows[0]?.result):db.readOperationalReport<{state:string;report_id:string|null}>(f.runtime,{sessionId:t.owner.sessionId,kind:'status',id:receipt.operation_id});
   try{
    let blocked=false;for(let n=0;n<100;n++){blocked=(await f.owner.query("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=$1 AND NOT granted) present",[key])).rows[0]?.present===true;if(blocked)break;await new Promise(r=>setTimeout(r,10));}expect(blocked).toBe(true);
    expect(await db.settleOperationalReport(wp,claim)).toMatchObject({status:'succeeded'});
   }finally{await gate.query('ROLLBACK');}
   const during=await pending;
   if(legacy)expect(during).toEqual({operation_id:receipt.operation_id,state:'available',report_id:null});
   else expect(during).toEqual({operation_id:receipt.operation_id,state:'processing',report_id:null});
   const after=await db.readOperationalReport<{state:string;report_id:string|null}>(f.runtime,{sessionId:t.owner.sessionId,kind:'status',id:receipt.operation_id});expect(after.state).toBe('available');expect(after.report_id).not.toBeNull();
   expect(await db.readOperationalReport(f.runtime,{sessionId:t.owner.sessionId,kind:'report',id:required(after.report_id)})).toMatchObject({id:after.report_id,version:1});results.push({legacy,during,after});
  }
  writeTestEvidence('r2-status-publication.json',results);
 }finally{await gate.query('ROLLBACK');gate.release();await endOwnedDatabasePool(wp);}
});
