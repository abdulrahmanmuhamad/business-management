import {required} from '../support/required-value.js';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {afterAll,beforeAll,expect,it} from 'vitest';
import * as db from '@bm/database';
import {createPosMigrationTenant} from '../support/pos-migration-fixture.js';
import {createCaptureNotificationTransport} from '@bm/integrations';
import {processOneNotificationDispatch} from '../../apps/worker/src/notifications.js';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {outageDatabase} from '../support/outage-database.mjs';
import {createOwnedDatabasePool,endOwnedDatabasePool} from '../support/owned-database-pool.js';
import { restrictPartner } from "../support/restricted-partner.js";
if(existsSync('.env'))process.loadEnvFile('.env');
// Claims deliberately span tenants. Reuse the existing real-runner disposable
// database lifecycle so another suite's retained queue is not this fixture's work.
const isolated=outageDatabase(process.env,db.createDatabasePool);
const runtime=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_DATABASE_URL??''),owner=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_MIGRATION_DATABASE_URL??''),worker=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_WORKER_DATABASE_URL??'');
let f:Awaited<ReturnType<typeof createPosMigrationTenant>>;
const people:Record<string,{member:string;user:string;sessionId:string;assignment:string}>={};
const scope=()=>({sessionId:f.owner.sessionId,locationId:f.locations[0]});
async function event(type='candidate.attention.v1',target=randomUUID(),loc=f.locations[0],actor=f.owner.userId){
  const id=randomUUID();
  await owner.query(`INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,payload)
   VALUES($1,$2,$3,'candidate',$4,1,$5,1,jsonb_build_object('id',$6::text,'kind','user'),'{}')`,[f.tenantId,id,loc,target,type,actor]);return id;
}
async function drain(){for(let i=0;i<1000;i++){const result=await db.processOneNotificationEvent(worker);if(result.status==='idle')return;expect(result.status).toBe('processed');}throw Error('Backlog exceeded test bound');}
// Ids and timestamps are random, so leak checks look only at the other fields.
function visibleText(item: Record<string, unknown>) { return Object.fromEntries(Object.entries(item).filter(([key]) => !['id', 'target_id', 'created_at'].includes(key))); }
async function list(sessionId=f.owner.sessionId){return db.listPersonalNotifications(runtime,{sessionId});}
beforeAll(async()=>{
 await isolated.setup();
 f=await createPosMigrationTenant(runtime,'Synthetic BM026');
 for(const role of ['manager','employee','partner'] as const){
  const user=await db.provisionIdentity(runtime,{email:`bm026-${randomUUID()}@example.invalid`,name:`Synthetic ${role}`,emailVerified:true});
  const member=await db.addTenantMembership(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectUserId:user,role,idempotencyKey:randomUUID()});
  if(role==='partner')await restrictPartner(runtime,{tenantId:f.tenantId,ownerUserId:f.owner.userId,membershipId:member,inspector:owner});
  const assignment=role==='partner'?'':await db.assignLocation(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,membershipId:member,locationId:f.locations[0],role,activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
  if(role!=='employee')await db.delegatePermission(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:member,
   grant:{locationId:f.locations[0],feature:'operations',actions:['view'],fields:['operations.*'],canDelegate:false},idempotencyKey:randomUUID()});
  const sessionId=randomUUID();await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
   VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`,[sessionId,user,randomUUID(),f.tenantId]);
  people[role]={member,user,sessionId,assignment};
 }
});
afterAll(async()=>{
 try{
  const closed=await Promise.allSettled([endOwnedDatabasePool(runtime),endOwnedDatabasePool(owner),endOwnedDatabasePool(worker)]);
  const errors=closed.filter(r=>r.status==='rejected').map(r=>r.reason);
  if(errors.length)throw new AggregateError(errors,'Notification fixture disconnect failed');
 }finally{await isolated.close();}
});
it('atomic outbox enqueue rolls back with business transaction; no worker sees uncommitted work',async()=>{
 const c=await owner.connect(),id=randomUUID();try{
  await c.query('BEGIN');await c.query(`INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,payload)
   VALUES($1,$2,$3,'candidate',$4,1,'candidate.attention.v1','{}')`,[f.tenantId,id,f.locations[0],randomUUID()]);
  expect((await c.query("SELECT count(*)::integer n FROM bm.outbox_deliveries WHERE event_id=$1 AND consumer='notifications-v1'",[id])).rows[0]?.n).toBe(1);
  expect((await owner.query('SELECT count(*)::integer n FROM bm.outbox_deliveries WHERE event_id=$1',[id])).rows[0]?.n).toBe(0);
  await c.query('ROLLBACK');expect((await owner.query('SELECT count(*)::integer n FROM bm.outbox_deliveries WHERE event_id=$1',[id])).rows[0]?.n).toBe(0);
 }finally{await c.query('ROLLBACK');c.release();}
});
it('current recipient/location matrix; employee hidden counts and forged personal detail',async()=>{
 await event();await event('candidate.attention.v1',randomUUID(),f.locations[1]);await drain();
 expect((await list()).items).toHaveLength(2);
 expect((await list(required(people.manager).sessionId)).items).toHaveLength(1);
 expect((await list(required(people.partner).sessionId)).items).toHaveLength(1);
 expect((await list(required(people.employee).sessionId)).items).toHaveLength(0);
 expect((await list(required(people.employee).sessionId)).unread_count).toBe(0);
 const id=required((await list()).items[0]).id;
 await expect(db.personalNotification(runtime,{sessionId:required(people.manager).sessionId,id})).rejects.toMatchObject({code:'BM404'});
 const foreign=await createPosMigrationTenant(runtime,'Synthetic BM026 foreign');
 await expect(db.personalNotification(runtime,{sessionId:foreign.owner.sessionId,id})).rejects.toMatchObject({code:'BM404'});
});
it('genuine concurrent workers converge to one inbox effect per event/recipient, and replay is harmless',async()=>{
 const id=await event();await Promise.all(Array.from({length:6},()=>db.processOneNotificationEvent(worker)));await drain();
 const counts=async()=> (await owner.query('SELECT recipient_id,count(*)::integer n FROM bm.notification_inbox WHERE tenant_id=$1 AND event_id=$2 GROUP BY recipient_id',[f.tenantId,id])).rows;
 expect(await counts()).toHaveLength(3);expect((await counts()).every(r=>r.n===1)).toBe(true);
 await owner.query("UPDATE bm.outbox_deliveries SET status='pending' WHERE tenant_id=$1 AND event_id=$2 AND consumer='notifications-v1'",[f.tenantId,id]);
 await drain();expect((await counts()).every(r=>r.n===1)).toBe(true);
 expect((await owner.query("SELECT count(*)::integer n FROM bm.consumer_effects WHERE tenant_id=$1 AND event_id=$2 AND consumer='notifications-v1'",[f.tenantId,id])).rows[0]?.n).toBe(1);
});
it('read/unread absolute state and immutable keyset traversal exclude later inserts',async()=>{
 for(let i=0;i<5;i++)await event();await drain();
 const first=await db.listPersonalNotifications(runtime,{sessionId:f.owner.sessionId,limit:2});expect(first.next_id).not.toBeNull();
 const original=(await list()).items.map(i=>i.id);await event();await drain();
 const ids=first.items.map(i=>i.id);let page=first;
 while(page.next_id){page=await db.listPersonalNotifications(runtime,{sessionId:f.owner.sessionId,limit:2,afterId:page.next_id,snapshot:first.snapshot});ids.push(...page.items.map(i=>i.id));}
 expect(ids).toEqual(original);expect(new Set(ids).size).toBe(ids.length);
 const id=required(ids[0]);expect((await db.personalNotification(runtime,{sessionId:f.owner.sessionId,id,read:true})).read).toBe(true);
 expect((await db.personalNotification(runtime,{sessionId:f.owner.sessionId,id,read:true})).read).toBe(true);
 expect((await db.personalNotification(runtime,{sessionId:f.owner.sessionId,id,read:false})).read).toBe(false);
 await expect(db.listPersonalNotifications(runtime,{sessionId:required(people.employee).sessionId,afterId:id,snapshot:first.snapshot,limit:2})).rejects.toMatchObject({code:'BM422'});
});
it('versioned preferences use idempotency and do not disable mandatory owner routing',async()=>{
 const pref=await db.notificationPreferences(runtime,f.owner.sessionId),key=randomUUID(),command={expected_version:pref.version,push_opt_in:false,email_fallback:false};
 const changed=await db.notificationPreferences(runtime,f.owner.sessionId,command,key);expect(changed.version).toBe(pref.version+1);
 expect(await db.notificationPreferences(runtime,f.owner.sessionId,command,key)).toEqual(changed);
 await expect(db.notificationPreferences(runtime,f.owner.sessionId,{...command,push_opt_in:true},key)).rejects.toMatchObject({code:'BM409'});
 const eventId=await event();await drain();
 expect((await owner.query("SELECT count(*)::integer n FROM bm.notification_dispatches d JOIN bm.notification_inbox i ON i.tenant_id=d.tenant_id AND i.id=d.notification_id WHERE i.event_id=$1 AND i.recipient_id=(SELECT id FROM bm.tenant_memberships WHERE tenant_id=$2 AND user_id=$3) AND d.channel='email'",[eventId,f.tenantId,f.owner.userId])).rows[0]?.n).toBe(1);
});
it('advance request and manager-created/decision events use real source actor without amounts or reasons',async()=>{
 const p=required(people.employee),input={sessionId:p.sessionId,employeeLocationId:p.assignment,amount:{currency:'USD',minorUnits:'12345'},requestedDate:new Date().toISOString().slice(0,10),idempotencyKey:randomUUID()};
 const a=await db.requestOwnAdvance(runtime,input);await drain();
 const privateItems=(await list(p.sessionId)).items.filter(n=>n.kind==='advance');expect(privateItems).toHaveLength(1);
 expect((await list(required(people.manager).sessionId)).items.filter(n=>n.kind==='advance')).toHaveLength(0);
 expect(JSON.stringify(privateItems.map(visibleText))).not.toMatch(/12345|reason|requested_amount|employee_location/);
 const row=(await owner.query('SELECT actor FROM bm.notification_inbox WHERE tenant_id=$1 AND id=$2',[f.tenantId,required(privateItems[0]).id])).rows[0];expect(row?.actor.id).toBe(p.user);
 expect(a.id).toBe(required(privateItems[0]).target_id);
 const payload=required((await owner.query("SELECT payload FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='advance.changed.v1' AND aggregate_version=1",[f.tenantId,a.id])).rows[0]).payload;
 expect(payload).toEqual({advance_id:a.id,version:1,subject_membership_id:p.member,state:'requested',payment_status:'unpaid',employee_location_id:p.assignment});
 await db.decideEmployeeAdvance(runtime,{sessionId:f.owner.sessionId,advanceId:a.id,expectedVersion:a.version,decision:'approve',reason:'PRIVATE-DECISION',idempotencyKey:randomUUID()});
 const created=await db.createManagerAdvance(runtime,{...scope(),employeeLocationId:p.assignment,amount:{currency:'USD',minorUnits:'6789'},idempotencyKey:randomUUID()});await drain();
 expect((await list()).items.filter(n=>n.kind==='advance').some(n=>n.target_id===created.id)).toBe(true);
 expect((await list(p.sessionId)).items.filter(n=>n.kind==='advance')).toHaveLength(3);
 expect((await list(required(people.manager).sessionId)).items.filter(n=>n.kind==='advance')).toHaveLength(0);
 // Ids and timestamps are random; only the text fields can leak an amount or a reason.
 expect(JSON.stringify((await list(p.sessionId)).items.map(visibleText))).not.toMatch(/6789|PRIVATE-DECISION/);
});
it('Payroll hidden-value invariance and exact-location permissions do not create manager/other employee notification counts',async()=>{
 const manager=required(people.manager),employee=required(people.employee);
 await db.assignLocation(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,membershipId:manager.member,locationId:f.locations[1],role:'manager',activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
 await db.delegatePermission(runtime,{tenantId:f.tenantId,actorUserId:f.owner.userId,subjectMembershipId:manager.member,grant:{locationId:f.locations[1],feature:'operations',actions:['view'],fields:['payroll'],canDelegate:false},idempotencyKey:randomUUID()});
 const beforeManager=await list(manager.sessionId),beforeEmployee=await list(employee.sessionId);
 for(const amount of ['1','9007199254740993']){
  const input={...scope(),occurredAt:new Date().toISOString(),method:'Cash' as const,purpose:'Payroll' as const,paySubjectId:employee.assignment,
   amount:{currency:'USD',minorUnits:amount},notes:`PRIVATE-${amount}`,idempotencyKey:randomUUID()};
  const created=await db.createPayout(runtime,input);
  await db.correctPayout(runtime,{...input,recordId:created.id,expectedVersion:1,idempotencyKey:randomUUID()});
 }
 await drain();expect(await list(manager.sessionId)).toEqual(beforeManager);expect(await list(employee.sessionId)).toEqual(beforeEmployee);
});
async function claimTarget(id:string){
 for(let i=0;i<1000;i++){
  const c=await db.claimNotificationDispatch(worker);
  if(c.status==='claimed'){
   if(c.id===id)return c;
   expect(await db.settleNotificationDispatch(worker,c.id,c.token,'accepted')).toBe(true);
  }else if(c.status==='idle')throw Error('Target dispatch not claimable');
 }
 throw Error('Dispatch backlog exceeded bound');
}
async function freshOwnerDispatch(){
 const eventId=await event();await drain();
 const row=(await owner.query(`SELECT d.id FROM bm.notification_dispatches d JOIN bm.notification_inbox i ON i.tenant_id=d.tenant_id AND i.id=d.notification_id
  JOIN bm.tenant_memberships m ON m.tenant_id=i.tenant_id AND m.id=i.recipient_id WHERE i.event_id=$1 AND m.user_id=$2 AND d.channel='email'`,[eventId,f.owner.userId])).rows[0];
 expect(row).toBeDefined();return required(row).id as string;
}
it('dispatch crash before claim commit rolls back; expired attempted send becomes unknown with no automatic duplicate',async()=>{
 const id=await freshOwnerDispatch();
 await owner.query("UPDATE bm.notification_dispatches SET available_at='2000-01-01' WHERE id=$1",[id]);
 await expect(db.withWorkerTransaction(worker,async c=>{const r=required((await c.query('SELECT bm.notification_dispatch_claim() result')).rows[0]).result;expect(r.id).toBe(id);throw Error('synthetic crash before commit');})).rejects.toThrow('synthetic crash');
 expect((await owner.query('SELECT status,attempts FROM bm.notification_dispatches WHERE id=$1',[id])).rows[0]).toEqual({status:'queued',attempts:0});
 const claim=await claimTarget(id);expect(claim.token).toMatch(/^[a-f0-9-]{36}$/u);
 await owner.query("UPDATE bm.notification_dispatches SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[id]);
 expect((await db.claimNotificationDispatch(worker)).status).toBe('unknown');
 expect(await db.settleNotificationDispatch(worker,id,claim.token,'accepted')).toBe(false);
 expect((await owner.query('SELECT status,attempts,outcome_code FROM bm.notification_dispatches WHERE id=$1',[id])).rows[0]).toEqual({status:'unknown',attempts:1,outcome_code:'ACK_UNCERTAIN'});
 expect(await db.notificationDispatchHealthy(worker)).toBe(false);
});
it('bounded explicit-rejection retries retain attempts/backoff and accepted ack replay is idempotent',async()=>{
 const id=await freshOwnerDispatch();
 for(let attempt=1;attempt<=3;attempt++){
  const c=await claimTarget(id);expect(await db.settleNotificationDispatch(worker,id,c.token,'retryable')).toBe(true);
  const row=(await owner.query('SELECT status,attempts,available_at>clock_timestamp() future FROM bm.notification_dispatches WHERE id=$1',[id])).rows[0];
  expect(row).toEqual({status:attempt===3?'failed':'queued',attempts:attempt,future:true});
  if(attempt<3)await owner.query('UPDATE bm.notification_dispatches SET available_at=clock_timestamp() WHERE id=$1',[id]);
 }
 const accepted=await freshOwnerDispatch(),claim=await claimTarget(accepted);
 expect(await db.settleNotificationDispatch(worker,accepted,claim.token,'accepted')).toBe(true);
 expect(await db.settleNotificationDispatch(worker,accepted,claim.token,'accepted')).toBe(true);
 expect((await owner.query('SELECT count(*)::integer n FROM bm.notification_attempts WHERE dispatch_id=$1',[accepted])).rows[0]?.n).toBe(1);
});
it('concurrent dispatch workers claim disjoint leases and the actual dispatcher captures only a minimal synthetic preview',async()=>{
 const ids=[];for(let i=0;i<6;i++)ids.push(await freshOwnerDispatch());
 await owner.query("UPDATE bm.notification_dispatches SET available_at='1999-01-01' WHERE id=ANY($1::uuid[])",[ids]);
 const claims=await Promise.all(Array.from({length:6},()=>db.claimNotificationDispatch(worker)));
 const claimed=claims.filter((c):c is db.NotificationDispatch=>c.status==='claimed');
 expect(claimed).toHaveLength(6);expect(new Set(claimed.map(c=>c.id)).size).toBe(6);expect(claimed.map(c=>c.id).sort()).toEqual(ids.sort());
 for(const c of claimed){expect(await db.settleNotificationDispatch(worker,c.id,randomUUID(),'accepted')).toBe(false);expect(await db.settleNotificationDispatch(worker,c.id,c.token,'accepted')).toBe(true);}
 const id=await freshOwnerDispatch(),directory=resolve('.local/bm026-evidence/captured-delivery'),capture=createCaptureNotificationTransport({mode:'test',directory});
 for(let i=0;i<1000;i++){
  await processOneNotificationDispatch(worker,capture);
  if((await owner.query('SELECT status FROM bm.notification_dispatches WHERE id=$1',[id])).rows[0]?.status==='accepted')break;
  if(i===999)throw Error('Capture did not converge');
 }
 const result=JSON.parse(readFileSync(resolve(directory,`${id}.json`),'utf8'));
 expect(result.acceptance).toBe('synthetic_capture');expect(result.preview).toEqual({title:'Business Management update',body:'Sign in to review your notifications.',url:'/notifications'});
 expect(JSON.stringify(result)).not.toMatch(/advance|payroll|amount|reason|endpoint|@/iu);
});
it('transport acceptance followed by a lost acknowledgment remains unknown and is never automatically resent',async()=>{
 const id=await freshOwnerDispatch(),directory=resolve('.local/bm026-evidence/ack-loss'),capture=createCaptureNotificationTransport({mode:'test',directory});
 await owner.query("UPDATE bm.notification_dispatches SET available_at='1990-01-01' WHERE id=$1",[id]);
 let calls=0;
 expect((await processOneNotificationDispatch(worker,{async send(envelope){expect(envelope.id).toBe(id);calls++;await capture.send(envelope);throw Error('Synthetic post-acceptance acknowledgment loss');}})).status).toBe('unknown');
 expect(calls).toBe(1);expect(JSON.parse(readFileSync(resolve(directory,`${id}.json`),'utf8')).acceptance).toBe('synthetic_capture');
 for(let i=0;i<3;i++)await processOneNotificationDispatch(worker,{async send(envelope){expect(envelope.id).not.toBe(id);return 'accepted';}});
 expect((await owner.query('SELECT status,attempts FROM bm.notification_dispatches WHERE id=$1',[id])).rows[0]).toEqual({status:'unknown',attempts:1});
});
it('push subscriptions bind recipient/session; invalid endpoints and logout preserve receipts and fall back once',async()=>{
 const p=await db.notificationPreferences(runtime,f.owner.sessionId);
 await db.notificationPreferences(runtime,f.owner.sessionId,{expected_version:p.version,push_opt_in:true,email_fallback:true},randomUUID());
 const sid=randomUUID();await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)`,[sid,f.owner.userId,randomUUID(),f.tenantId]);
 const subscription={endpoint:`https://push.example.invalid/${randomUUID()}`,p256dh:'B'.repeat(87),auth:'a'.repeat(22)};
 expect(await db.notificationSubscription(runtime,sid,subscription)).toEqual({active:true});
 await expect(db.notificationSubscription(runtime,required(people.employee).sessionId,subscription)).rejects.toMatchObject({code:'BM409'});
 let eid=await event();await drain();
 let id=required((await owner.query(`SELECT d.id FROM bm.notification_dispatches d JOIN bm.notification_inbox i ON i.tenant_id=d.tenant_id AND i.id=d.notification_id WHERE i.event_id=$1 AND d.channel='push'`,[eid])).rows[0]).id as string;
 const c=await claimTarget(id);expect(c.subscription?.endpoint).toBe(subscription.endpoint);
 expect(await db.settleNotificationDispatch(worker,id,c.token,'invalid_endpoint')).toBe(true);
 expect((await owner.query('SELECT active FROM bm.notification_subscriptions WHERE endpoint=$1',[subscription.endpoint])).rows[0]?.active).toBe(false);
 const fallback=async()=> (await owner.query(`SELECT count(*)::integer n FROM bm.notification_dispatches d JOIN bm.notification_inbox i ON i.tenant_id=d.tenant_id AND i.id=d.notification_id WHERE i.event_id=$1 AND d.channel='email' AND i.recipient_id=(SELECT id FROM bm.tenant_memberships WHERE tenant_id=$2 AND user_id=$3)`,[eid,f.tenantId,f.owner.userId])).rows[0]?.n;
 expect(await fallback()).toBe(1);expect(await db.settleNotificationDispatch(worker,id,c.token,'invalid_endpoint')).toBe(true);expect(await fallback()).toBe(1);
 await db.notificationSubscription(runtime,sid,subscription);eid=await event();await drain();
 id=required((await owner.query(`SELECT d.id FROM bm.notification_dispatches d JOIN bm.notification_inbox i ON i.tenant_id=d.tenant_id AND i.id=d.notification_id WHERE i.event_id=$1 AND d.channel='push'`,[eid])).rows[0]).id as string;
 await runtime.query('DELETE FROM bm_auth.sessions WHERE id=$1',[sid]);
 expect((await owner.query('SELECT session_id FROM bm.notification_subscriptions WHERE endpoint=$1',[subscription.endpoint])).rows[0]?.session_id).toBeNull();
 expect((await owner.query('SELECT active FROM bm.notification_subscriptions WHERE endpoint=$1',[subscription.endpoint])).rows[0]?.active).toBe(false);
 for(let i=0;i<100;i++){const result=await db.claimNotificationDispatch(worker);if(result.status==='claimed')await db.settleNotificationDispatch(worker,result.id,result.token,'accepted');if((await owner.query('SELECT status FROM bm.notification_dispatches WHERE id=$1',[id])).rows[0]?.status==='suppressed')break;}
 expect((await owner.query('SELECT status FROM bm.notification_dispatches WHERE id=$1',[id])).rows[0]?.status).toBe('suppressed');expect(await fallback()).toBe(1);
});
it('revocation before dispatch/read/replay removes cached rows and unread counts',async()=>{
 const sid=required(people.manager).sessionId,items=await list(sid);expect(items.items.length).toBeGreaterThan(0);
 const eid=await event();await drain();
 const dispatchId=required((await owner.query(`SELECT d.id FROM bm.notification_dispatches d JOIN bm.notification_inbox i ON i.tenant_id=d.tenant_id AND i.id=d.notification_id
  WHERE i.event_id=$1 AND i.recipient_id=$2 AND d.channel='email'`,[eid,required(people.manager).member])).rows[0]).id as string;
 await owner.query("UPDATE bm.notification_dispatches SET available_at='1980-01-01' WHERE id=$1",[dispatchId]);
 await owner.query("UPDATE bm.permission_grants SET revoked_at=clock_timestamp() WHERE tenant_id=$1 AND membership_id=$2",[f.tenantId,required(people.manager).member]);
 expect((await db.claimNotificationDispatch(worker)).status).toBe('suppressed');
 expect((await owner.query('SELECT status FROM bm.notification_dispatches WHERE id=$1',[dispatchId])).rows[0]?.status).toBe('suppressed');
 expect((await list(sid)).items).toEqual([]);expect((await list(sid)).unread_count).toBe(0);
 await expect(db.personalNotification(runtime,{sessionId:sid,id:required(items.items[0]).id,read:true})).rejects.toMatchObject({code:'BM404'});
 await owner.query("UPDATE bm.outbox_deliveries SET status='pending' WHERE event_id=$1 AND consumer='notifications-v1'",[eid]);
 await event();await drain();expect((await list(sid)).items).toEqual([]);
});
