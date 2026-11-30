import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {afterAll,expect,it} from 'vitest';
import * as db from '@bm/database';
import {createPosMigrationTenant} from '../support/pos-migration-fixture.js';
import {reconciliationFixture} from '../support/pnc-reconciliation-fixture.js';
import {required} from '../support/required-value.js';
if(existsSync('.env'))process.loadEnvFile('.env');
const runtime=db.createDatabasePool(process.env.TEST_DATABASE_URL??''),owner=db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??''),worker=db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL??'');
afterAll(async()=>{
 try{while((await db.processOnePncFoundationJob(worker)).status!=='idle'){/* settle synthetic review capture receipts */}}
 finally{await Promise.all([runtime.end(),owner.end(),worker.end()]);}
});
async function drain(){for(let n=0;n<10000;n++){const r=await db.processOneNotificationEvent(worker);if(r.status==='idle')return;if(r.status==='quarantined')throw Error('Notification event quarantined');}throw Error('Notification queue exceeded test bound');}
async function kinds(sessionId:string){return (await db.listPersonalNotifications(runtime,{sessionId})).items.map(n=>n.kind);}
it('actual Fuel events alert only for a complete nonzero mismatch, never missing/stale coverage or a resolved zero',async()=>{
 const t=await createPosMigrationTenant(runtime,'Synthetic notification Fuel'),base={sessionId:t.owner.sessionId,locationId:t.locations[0]},date=new Date().toISOString().slice(0,10);
 const config=await db.discoverFuel(runtime,{...base,collection:'configuration'}),grade=required(config.items.find(i=>i.kind==='grade'&&i.label==='Regular')),
  tank=required(config.items.find(i=>i.kind==='tank'&&i.grade_id===grade.id));
 const worksheet={business_date:date,grade_id:grade.id,tank_id:tank.id,shift_assignment_id:null};
 const create=(kind:string,gallons:string,version:number)=>db.mutateFuel(runtime,{...base,action:'create',idempotencyKey:randomUUID(),payload:{...worksheet,kind,gallons,occurred_at:`${date}T12:00:00Z`,expected_worksheet_version:version}});
 await create('opening','100',0);await create('sold','10',1);const closing=await create('closing','80',2);await drain();expect(await kinds(t.owner.sessionId)).not.toContain('fuel_issue');
 await db.mutateFuel(runtime,{...base,action:'confirm',idempotencyKey:randomUUID(),payload:{...worksheet,expected_version:3,mode:'no_deliveries',confirmed_delivery_ids:[]}});
 await drain();expect((await kinds(t.owner.sessionId)).filter(k=>k==='fuel_issue')).toHaveLength(1);
 const duplicateIntents=await owner.query(`SELECT i.event_id,count(*)::integer items FROM bm.notification_inbox i
  WHERE i.tenant_id=$1 AND i.event_id IS NOT NULL GROUP BY i.recipient_id,i.event_id HAVING count(*)>1`,[t.tenantId]);
 expect(duplicateIntents.rows).toEqual([]);
 expect((await kinds(t.owner.sessionId)).filter(k=>k==='correction')).toHaveLength(0);
 await db.mutateFuel(runtime,{...base,action:'correct',recordId:String(closing.id),idempotencyKey:randomUUID(),payload:{expected_version:1,gallons:'90',occurred_at:`${date}T12:00:00Z`,reason:'Synthetic resolved mismatch'}});
 await drain();expect((await kinds(t.owner.sessionId)).filter(k=>k==='fuel_issue')).toHaveLength(1);
 const current=await db.getFuelWorksheet(runtime,{...base,businessDate:date,gradeId:String(grade.id),tankId:String(tank.id)});expect(current?.over_short).toBe('0');
 await create('delivery','1',Number(current?.version));await drain();expect((await kinds(t.owner.sessionId)).filter(k=>k==='fuel_issue')).toHaveLength(1);
});
it('actual PNC source/import and comparison events route exceptions, while matched comparison creates no false exception',async()=>{
 const f=await reconciliationFixture(runtime,owner,db);
 await drain();expect((await kinds(f.base.sessionId)).filter(k=>k==='import')).toHaveLength(1);
 async function compare(){
  const op=await db.enqueuePncReconciliation(runtime,{...f.base,windowId:f.report.window_id,command:f.command(),idempotencyKey:randomUUID()});
  for(let n=0;n<100;n++){
   const claim=await db.claimPncReconciliation(worker);expect(claim.status).toBe('claimed');await db.settlePncReconciliation(worker,claim);
   const status=await db.readPncComparison<{state:string}>(runtime,{...f.base,kind:'status',recordId:op.operation_id});if(status.state==='succeeded')return;
  }throw Error('Synthetic comparison did not settle');
 }
 await compare();await drain();expect((await kinds(f.base.sessionId)).filter(k=>k==='pnc_issue')).toHaveLength(1);
 // The window matches after the fix: no new notice is filed, and the earlier mismatch notice is done (post-#240 audit CP20, migration 219).
 await f.drop();await compare();await drain();
 expect(required((await owner.query("SELECT count(*)::int AS n FROM bm.notification_inbox WHERE tenant_id=$1 AND kind='pnc_issue'",[f.tenant])).rows[0]).n).toBe(1);
 expect((await kinds(f.base.sessionId)).filter(k=>k==='pnc_issue')).toHaveLength(0);
});
it('real reporting publication routes once, while an orphan envelope cannot invent an authorized report or POS link',async()=>{
 const t=await createPosMigrationTenant(runtime,'Synthetic notification revision'),orphan=randomUUID(),missingReport=randomUUID();
 await owner.query(`INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,actor,payload)
  VALUES($1,$2,$3,'daily_report',$4,2,'report.revision.published.v1',jsonb_build_object('id',$5::text,'kind','user'),jsonb_build_object('report_id',$4::uuid,'report_version',2,'supersedes_id',NULL,'window_id',NULL,'affected_periods','[]'::jsonb))`,[t.tenantId,orphan,t.locations[0],missingReport,t.owner.userId]);
 await drain();expect((await db.listPersonalNotifications(runtime,{sessionId:t.owner.sessionId})).items).toHaveLength(0);
 const request=await db.requestOperationalReport(runtime,{sessionId:t.owner.sessionId,command:{location_ids:[t.locations[0]],period:'daily',from_date:'2026-01-01',through_date:'2026-01-01',format:'json'},idempotencyKey:randomUUID()});
 const claim=await db.claimOperationalReport(worker);expect(claim.job_id).toBe(request.operation_id);expect(await db.settleOperationalReport(worker,claim)).toMatchObject({status:'succeeded'});
 const status=await db.readOperationalReport<{report_id:string}>(runtime,{sessionId:t.owner.sessionId,kind:'status',id:request.operation_id});
 const id=required((await owner.query("SELECT id FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='report.revision.published.v1'",[t.tenantId,status.report_id])).rows[0]).id as string;
 await drain();let page=await db.listPersonalNotifications(runtime,{sessionId:t.owner.sessionId});expect(page.items).toHaveLength(1);expect(required(page.items[0]).kind).toBe('report_revision');
 const detail=await db.personalNotification(runtime,{sessionId:t.owner.sessionId,id:required(page.items[0]).id});expect(detail.href).toMatch(new RegExp(`^/reports\\?location=${t.locations[0]}&revision=[0-9a-f-]{36}$`,'u'));expect(detail.title).toBe('Report revision available');
 await owner.query("UPDATE bm.outbox_deliveries SET status='pending' WHERE event_id=$1 AND consumer='notifications-v1'",[id]);await drain();page=await db.listPersonalNotifications(runtime,{sessionId:t.owner.sessionId});expect(page.items).toHaveLength(1);
});
it('real schedule publication attributes the actor and routes only personal assignment or current Schedules permission',async()=>{
 const t=await createPosMigrationTenant(runtime,'Synthetic notification schedule'),user=await db.provisionIdentity(runtime,{email:`schedule-notification-${randomUUID()}@example.invalid`,name:'Synthetic scheduled employee',emailVerified:true});
 const member=await db.addTenantMembership(runtime,{tenantId:t.tenantId,actorUserId:t.owner.userId,subjectUserId:user,role:'employee',idempotencyKey:randomUUID()}),assignment=await db.assignLocation(runtime,{tenantId:t.tenantId,actorUserId:t.owner.userId,membershipId:member,locationId:t.locations[0],role:'employee',activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
 const sid=randomUUID();await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)`,[sid,user,randomUUID(),t.tenantId]);
 const date=new Date().toISOString().slice(0,10),draft=await db.createScheduleVersion(runtime,{sessionId:t.owner.sessionId,locationId:t.locations[0],label:'Synthetic notification schedule',idempotencyKey:randomUUID()});
 await db.publishScheduleVersion(runtime,{sessionId:t.owner.sessionId,scheduleVersionId:draft.scheduleVersionId,expectedScheduleVersion:draft.version,assignments:[{employeeLocationId:assignment,localDate:date,localStartAt:`${date}T08:00:00`,localEndAt:`${date}T16:00:00`,resolvedStartAt:`${date}T08:00:00Z`,resolvedEndAt:`${date}T16:00:00Z`,startUtcOffsetSeconds:0,endUtcOffsetSeconds:0,responsibilities:['operations'],overlapApproved:false}],idempotencyKey:randomUUID()});
 await drain();expect(await kinds(sid)).toEqual(['schedule_change']);expect(await kinds(t.owner.sessionId)).toEqual(['schedule_change']);
 const actors=(await owner.query("SELECT actor FROM bm.notification_inbox WHERE tenant_id=$1 AND kind='schedule_change'",[t.tenantId])).rows;
 expect(actors).toHaveLength(2);expect(actors.every(a=>a.actor.id===t.owner.userId&&a.actor.kind==='user')).toBe(true);
});
// Post-#240 audit CP28 (migration 225): the notice opens the published week, for the employee and the owner.
it('a schedule notice for next week opens that week',async()=>{
 const t=await createPosMigrationTenant(runtime,'Synthetic notification next week'),user=await db.provisionIdentity(runtime,{email:`schedule-week-${randomUUID()}@example.invalid`,name:'Synthetic next week employee',emailVerified:true});
 const member=await db.addTenantMembership(runtime,{tenantId:t.tenantId,actorUserId:t.owner.userId,subjectUserId:user,role:'employee',idempotencyKey:randomUUID()}),assignment=await db.assignLocation(runtime,{tenantId:t.tenantId,actorUserId:t.owner.userId,membershipId:member,locationId:t.locations[0],role:'employee',activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
 const sid=randomUUID();await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)`,[sid,user,randomUUID(),t.tenantId]);
 const day=new Date(Date.now()+9*86400000),date=day.toISOString().slice(0,10),monday=new Date(Date.UTC(day.getUTCFullYear(),day.getUTCMonth(),day.getUTCDate()-((day.getUTCDay()+6)%7))).toISOString().slice(0,10);
 const draft=await db.createScheduleVersion(runtime,{sessionId:t.owner.sessionId,locationId:t.locations[0],label:'Synthetic next week',idempotencyKey:randomUUID()});
 await db.publishScheduleVersion(runtime,{sessionId:t.owner.sessionId,scheduleVersionId:draft.scheduleVersionId,expectedScheduleVersion:draft.version,assignments:[{employeeLocationId:assignment,localDate:date,localStartAt:`${date}T08:00:00`,localEndAt:`${date}T16:00:00`,resolvedStartAt:`${date}T08:00:00Z`,resolvedEndAt:`${date}T16:00:00Z`,startUtcOffsetSeconds:0,endUtcOffsetSeconds:0,responsibilities:['operations'],overlapApproved:false}],idempotencyKey:randomUUID()});
 await drain();
 for(const session of [sid,t.owner.sessionId]){
  const item=required((await db.listPersonalNotifications(runtime,{sessionId:session})).items.find(i=>i.kind==='schedule_change'));
  const detail=await db.personalNotification(runtime,{sessionId:session,id:item.id});
  expect(detail.href).toBe(`/schedule?location=${t.locations[0]}&date=${monday}`);
 }
});
it('platform role and READ_ONLY/FULL support, including expiry, never create personal business subscriptions',async()=>{
 const t=await createPosMigrationTenant(runtime,'Synthetic notification support');
 for(const mode of ['READ_ONLY','FULL'] as const){
  const user=await db.provisionIdentity(runtime,{email:`notification-admin-${randomUUID()}@example.invalid`,name:'Synthetic notification admin',emailVerified:true});await owner.query('INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)',[user]);
  const sid=randomUUID();await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp())`,[sid,user,randomUUID()]);
  await expect(db.listPersonalNotifications(runtime,{sessionId:sid})).rejects.toMatchObject({code:'BM404'});
  const startsAt=new Date(Date.now()-3600000).toISOString(),endsAt=new Date(Date.now()+3000).toISOString(),recordTypes=['operations'] as const,actions=['view'] as const,fields=['operations.*'];
  const request=await db.requestSupportGrant(runtime,{sessionId:sid,administratorId:user,locationIds:[t.locations[0]],mode,recordTypes,actions,fields,startsAt,endsAt,idempotencyKey:randomUUID()});
  const grant=await db.approveOrExtendSupportGrant(runtime,{sessionId:t.owner.sessionId,grantId:request.id,expectedVersion:request.version,mode,recordTypes,actions,fields,startsAt,endsAt,idempotencyKey:randomUUID()});
  await runtime.query('UPDATE bm_auth.sessions SET selected_tenant_id=$2,selected_support_grant_id=$3 WHERE id=$1',[sid,t.tenantId,grant.id]);
  await expect(db.listPersonalNotifications(runtime,{sessionId:sid})).rejects.toMatchObject({code:'BM404'});
  await owner.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM $1::timestamptz-clock_timestamp()))+0.02)',[endsAt]);
  await expect(db.notificationPreferences(runtime,sid)).rejects.toMatchObject({code:'BM404'});
 }
});
