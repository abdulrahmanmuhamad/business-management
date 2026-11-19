import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterAll, expect, it } from 'vitest';
import * as db from '@bm/database';
import { createPosMigrationTenant, createPosMigrationEvidence } from '../support/pos-migration-fixture.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const runtime=db.createDatabasePool(process.env.TEST_DATABASE_URL??'');
const inspect=db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??'');
afterAll(async()=>{await Promise.all([runtime.end(),inspect.end()]);});
async function fixture(){
 const f=await createPosMigrationTenant(runtime,'Synthetic BM025 R1');
 const scope={sessionId:f.owner.sessionId,locationId:f.locations[0]};
 const update=async(command:Omit<db.LocationSettingsCommand,'expected_version'>)=>{
  const current=await db.getLocationSettings(runtime,scope);
  return db.updateLocationSettings(runtime,{...scope,command:{expected_version:current.version,...command},idempotencyKey:randomUUID()});
 };
 const facts=async()=> (await inspect.query(`SELECT
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM bm.business_days t WHERE tenant_id=$1) days,
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM bm.operation_records t WHERE tenant_id=$1) records,
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY operation_revision_id) FROM bm.safe_drop_revisions t WHERE tenant_id=$1) drops,
  (SELECT count(*) FROM bm.location_settings_revisions WHERE tenant_id=$1) history,
  (SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1) audit,
  (SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1) outbox,
  (SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1) keys`,[f.tenantId])).rows;
 return {f,scope,update,facts};
}

it('R1 empty locations permit supported calendar/currency edits with exact replay, restrictions and stale conflicts',async()=>{
 const {scope,update,facts}=await fixture();
 const changed=await update({timezone:'America/New_York',currency:'USD',currency_precision:2,business_day_cutoff:'01:30',pnc_cutoff:'21:30'});
 expect(changed).toMatchObject({timezone:'America/New_York',currency:'USD',currency_precision:2,business_day_cutoff:'01:30',pnc_cutoff:'21:30',transitions:{can_manage:true,timezone:[],currency:[],business_day_cutoff:[]}});
 const key=randomUUID(),command={expected_version:changed.version,currency:'USD',currency_precision:2};
 const first=await db.updateLocationSettings(runtime,{...scope,command,idempotencyKey:key}),before=await facts();
 expect(await db.updateLocationSettings(runtime,{...scope,command,idempotencyKey:key})).toEqual(first);
 await expect(db.updateLocationSettings(runtime,{...scope,command:{...command,name:'Changed replay payload'},idempotencyKey:key})).rejects.toMatchObject({code:'BM409'});
 await expect(db.updateLocationSettings(runtime,{...scope,command,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM409'});
 expect(await facts()).toEqual(before);
});

it('R1 populated days, exact amounts, source evidence, deadlines and original configuration survive transitions; future work uses new settings',async()=>{
 const {f,scope,update}=await fixture();
 const drop=await db.createSafeDrop(runtime,{...scope,occurredAt:'2026-01-10T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'9007199254740993'},idempotencyKey:randomUUID()});
 const evidence=await createPosMigrationEvidence(inspect,f,scope.locationId);
 await db.submitPosReport(runtime,{...scope,business_date:'2026-01-10',shift_assignment_id:null,evidence_id:evidence,evidence_version:1,override_note:'Synthetic preserved source',idempotencyKey:randomUUID()});
 const oldDay=(await db.listSafeDrops(runtime,{...scope,businessDate:'2026-01-10'})).businessDay;
 const protectedFacts=async()=> (await inspect.query(`SELECT
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM bm.business_days t WHERE tenant_id=$1) days,
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM bm.pos_reports t WHERE tenant_id=$1) pos,
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM bm.operation_records t WHERE tenant_id=$1) records,
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY operation_revision_id) FROM bm.safe_drop_revisions t WHERE tenant_id=$1) drops`,[f.tenantId])).rows;
 const before=await protectedFacts();
 const changed=await update({timezone:'America/New_York',business_day_cutoff:'02:30',pnc_cutoff:'21:30',currency:'USD',currency_precision:2});
 expect(await protectedFacts()).toEqual(before);
 expect(await db.getSafeDrop(runtime,{...scope,recordId:drop.id})).toMatchObject({amount:drop.amount,occurredAt:drop.occurredAt,businessDate:drop.businessDate,editableUntil:drop.editableUntil,originalAuthorId:drop.originalAuthorId});
 const old=await db.listSafeDrops(runtime,{...scope,businessDate:'2026-01-10'});
 expect(old.businessDay).toEqual(oldDay);expect(old.totals.total).toEqual({currency:'USD',minorUnits:'9007199254740993'});
 const fresh=await db.createSafeDrop(runtime,{...scope,occurredAt:'2026-03-08T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'9007199254740994'},idempotencyKey:randomUUID()});
 const spring=await db.listSafeDrops(runtime,{...scope,businessDate:fresh.businessDate});
 expect(spring.businessDay).toMatchObject({timezone:'America/New_York',currency:'USD',locationConfigurationVersion:changed.version});
 expect(new Date(spring.businessDay.startsAt).toISOString()).toBe('2026-03-08T07:30:00.000Z');
 expect(new Date(spring.businessDay.endsAt).toISOString()).toBe('2026-03-09T06:30:00.000Z');
 expect(spring.totals.total).toEqual({currency:'USD',minorUnits:'9007199254740994'});
 await expect(db.createSafeDrop(runtime,{...scope,occurredAt:'2026-03-08T13:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'EUR',minorUnits:'1'},idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM422'});
 await update({business_day_cutoff:'01:30'});
 const fall=await db.createSafeDrop(runtime,{...scope,occurredAt:'2026-11-01T05:45:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'1'},idempotencyKey:randomUUID()});
 expect(fall.businessDate).toBe('2026-10-31');
 const fallDay=(await db.listSafeDrops(runtime,{...scope,businessDate:fall.businessDate})).businessDay;
 expect(new Date(fallDay.startsAt).toISOString()).toBe('2026-10-31T05:30:00.000Z');
 expect(new Date(fallDay.endsAt).toISOString()).toBe('2026-11-01T06:30:00.000Z');
});

it('R1 D-20 containing history wins; a later start time makes a longer transition day instead of refusing (19 Nov 2026)',async()=>{
 const {scope,update,facts}=await fixture();
 const create=(occurredAt:string)=>db.createSafeDrop(runtime,{...scope,occurredAt,category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'1'},idempotencyKey:randomUUID()});
 await create('2026-01-10T12:00:00Z');
 const saved=(await facts())[0].days;
 await update({business_day_cutoff:'01:00'});
 expect((await create('2026-01-10T00:00:00Z')).businessDate).toBe('2026-01-10');
 // Between the saved day's end (00:00) and the new start (01:00): next label, not a refusal.
 expect((await create('2026-01-11T00:30:00Z')).businessDate).toBe('2026-01-11');
 expect((await create('2026-01-11T12:00:00Z')).businessDate).toBe('2026-01-11');
 expect((await create('2026-01-12T00:30:00Z')).businessDate).toBe('2026-01-11');
 expect((await create('2026-01-12T01:00:00Z')).businessDate).toBe('2026-01-12');
 const days=(await facts())[0].days as {business_date:string;starts_at:string;ends_at:string}[];
 const byDate=Object.fromEntries(days.map(d=>[d.business_date,d]));
 expect(new Date(byDate['2026-01-11']?.starts_at??'').toISOString()).toBe('2026-01-11T00:00:00.000Z');
 expect(new Date(byDate['2026-01-11']?.ends_at??'').toISOString()).toBe('2026-01-12T01:00:00.000Z');
 expect(new Date(byDate['2026-01-12']?.starts_at??'').toISOString()).toBe('2026-01-12T01:00:00.000Z');
 // The saved day is never rewritten.
 expect(days.find(d=>d.business_date==='2026-01-10')).toEqual(saved.find((d:{business_date:string})=>d.business_date==='2026-01-10'));
 expect((await db.listSafeDrops(runtime,{...scope,businessDate:'2026-01-10'})).businessDay.businessDate).toBe('2026-01-10');
 expect((await db.listSafeDrops(runtime,{...scope,businessDate:'2026-01-11'})).businessDay.businessDate).toBe('2026-01-11');
});

it('an earlier start time makes a shorter transition day; listing a later date before any entry also works',async()=>{
 const {scope,update,facts}=await fixture();
 const create=(occurredAt:string)=>db.createSafeDrop(runtime,{...scope,occurredAt,category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'1'},idempotencyKey:randomUUID()});
 await update({business_day_cutoff:'02:00'});
 expect((await create('2026-03-10T12:00:00Z')).businessDate).toBe('2026-03-10');
 await update({business_day_cutoff:'01:00'});
 expect((await create('2026-03-11T01:30:00Z')).businessDate).toBe('2026-03-10');
 expect((await create('2026-03-11T02:00:00Z')).businessDate).toBe('2026-03-11');
 expect((await create('2026-03-12T01:00:00Z')).businessDate).toBe('2026-03-12');
 const days=(await facts())[0].days as {business_date:string;starts_at:string;ends_at:string}[];
 const d11=days.find(d=>d.business_date==='2026-03-11');
 expect(new Date(d11?.starts_at??'').toISOString()).toBe('2026-03-11T02:00:00.000Z');
 expect(new Date(d11?.ends_at??'').toISOString()).toBe('2026-03-12T01:00:00.000Z');
 await update({business_day_cutoff:'03:00'});
 const listed=await db.listSafeDrops(runtime,{...scope,businessDate:'2026-03-13'});
 expect(listed.businessDay.businessDate).toBe('2026-03-13');
 // 02:00 is after the saved 12 Mar (ends 01:00) and before the new 03:00 start: it opens 13 Mar.
 expect((await create('2026-03-13T02:00:00Z')).businessDate).toBe('2026-03-13');
});

it('R1 competing settings changes commit one version; dependent writes serialize with settings in both orders',async()=>{
 const {f,scope,update}=await fixture(),initial=await db.getLocationSettings(runtime,scope);
 const results=await Promise.allSettled(['First concurrent name','Second concurrent name'].map(name=>db.updateLocationSettings(runtime,{...scope,command:{expected_version:initial.version,name},idempotencyKey:randomUUID()})));
 expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
 expect(results.filter(r=>r.status==='rejected').map(r=>r.reason.code)).toEqual(['BM409']);
 const client=await inspect.connect();
 try{
  const blocker=(await client.query('SELECT pg_backend_pid() pid')).rows[0]?.pid;
  await client.query('BEGIN');await client.query('SET LOCAL ROLE bm_queue_executor');
  await client.query("SELECT * FROM bm.operations_business_day_for_date($1,$2,'2026-01-10',true)",[f.tenantId,scope.locationId]);
  const transition=update({name:'Serialized first transition'});
  // Wait for the actual PostgreSQL row-lock wait, not a timing assumption.
  let waiting=false;
  for(let n=0;n<100&&!waiting;n++){
   waiting=(await inspect.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) waiting',[blocker])).rows[0]?.waiting===true;
   if(!waiting)await new Promise(r=>setTimeout(r,10));
  }
  expect(waiting).toBe(true);await client.query('COMMIT');await transition;
  const old=await db.listSafeDrops(runtime,{...scope,businessDate:'2026-01-10'});expect(old.businessDay.currency).toBe('USD');
  const writer=await runtime.connect();try{
  const writerPid=(await writer.query('SELECT pg_backend_pid() pid')).rows[0]?.pid;
  await writer.query('BEGIN');await writer.query('SET LOCAL ROLE bm_app');
  const settings=await db.getLocationSettings(runtime,scope);
  await writer.query('SELECT bm.location_settings_update($1,NULL,$2,$3::jsonb,$4)',[scope.sessionId,scope.locationId,JSON.stringify({expected_version:settings.version,currency:'USD',currency_precision:2}),randomUUID()]);
  const dependent=db.createSafeDrop(runtime,{...scope,occurredAt:'2026-02-10T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'1'},idempotencyKey:randomUUID()});
  waiting=false;
  for(let n=0;n<100&&!waiting;n++){
   waiting=(await inspect.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) waiting',[writerPid])).rows[0]?.waiting===true;
   if(!waiting)await new Promise(r=>setTimeout(r,10));
  }
  expect(waiting).toBe(true);await writer.query('COMMIT');expect((await dependent).amount.currency).toBe('USD');
  }finally{await writer.query('ROLLBACK');writer.release();}
 }finally{await client.query('ROLLBACK');client.release();}
});

it('R1 schedule-dependent timezone rejection is bounded; permitted currency/cutoff changes preserve published facts',async()=>{
 const {scope,update,facts}=await fixture();
 await db.createScheduleVersion(runtime,{...scope,label:'Synthetic frozen draft',idempotencyKey:randomUUID()});
 const before=await facts(),settings=await db.getLocationSettings(runtime,scope);
 expect(settings.transitions?.timezone).toEqual(['dependent_history_requires_review']);
 await expect(update({timezone:'America/New_York'})).rejects.toMatchObject({code:'BM409'});expect(await facts()).toEqual(before);
 expect(await update({currency:'USD',pnc_cutoff:'21:30',business_day_cutoff:'01:00'})).toMatchObject({currency:'USD',pnc_cutoff:'21:30',business_day_cutoff:'01:00'});
});

it('R1 busy PNC work causes retryable settings conflict without partial state or a lock-order deadlock',async()=>{
 const {scope,update,facts}=await fixture(),client=await inspect.connect();
 const before=await facts();
 try{
  await client.query('BEGIN');await client.query("SELECT pg_advisory_xact_lock(hashtextextended('pnc:'||$1::text,0))",[scope.locationId]);
  await expect(update({name:'PNC fence name'})).rejects.toMatchObject({code:'BM409'});expect(await facts()).toEqual(before);
  await client.query('COMMIT');expect((await update({name:'PNC fence name'})).name).toBe('PNC fence name');
 }finally{await client.query('ROLLBACK');client.release();}
});

it('R1 workforce amounts and pay periods prevent reinterpretation while independent cutoff changes stay available',async()=>{
 const {f,scope,update,facts}=await fixture();
 const user=await db.provisionIdentity(runtime,{email:`r1-pay-${randomUUID()}@example.invalid`,name:'Synthetic R1 employee',emailVerified:true});
 const membership=await db.addTenantMembership(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectUserId:user,role:'employee',idempotencyKey:randomUUID()});
 const employeeLocationId=await db.assignLocation(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,membershipId:membership,locationId:scope.locationId,role:'employee',activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
 await db.setPayday(runtime,{...scope,employeeLocationId,periodStart:'2026-01-05',periodEnd:'2026-01-11',payDate:'2026-01-16',workweekPolicyId:null,scheduleLabel:'Synthetic weekly',idempotencyKey:randomUUID()});
 await db.setEffectiveRate(runtime,{...scope,employeeLocationId,hourlyRate:'18.123456',currency:'USD',effectiveFrom:'2026-01-01T00:00:00Z',effectiveUntil:null,calculationPolicyId:randomUUID(),idempotencyKey:randomUUID()});
 const rows=async()=> (await inspect.query(`SELECT (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM bm.employee_location_rates t WHERE tenant_id=$1) rates,
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM bm.employee_location_paydays t WHERE tenant_id=$1) paydays`,[f.tenantId])).rows;
 const before=await facts(),pay=await rows();expect(pay[0]?.rates).toHaveLength(1);expect(pay[0]?.paydays).toHaveLength(1);
 for(const command of [{currency:'EUR'},{currency_precision:0},{timezone:'America/New_York'}])await expect(update(command)).rejects.toMatchObject({code:'BM409'});
 expect(await facts()).toEqual(before);expect(await rows()).toEqual(pay);
 await update({business_day_cutoff:'01:30',pnc_cutoff:'21:30'});expect(await rows()).toEqual(pay);
});
