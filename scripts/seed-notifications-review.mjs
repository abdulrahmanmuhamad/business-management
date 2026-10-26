import {randomUUID} from 'node:crypto';
import * as db from '../packages/database/dist/index.js';
import {createCaptureNotificationTransport} from '../packages/integrations/dist/index.js';
import {processOneNotificationDispatch} from '../apps/worker/dist/notifications.js';
import {resolve} from 'node:path';
import {loadEnvironment,requireLocalInfrastructure} from './environment.mjs';
loadEnvironment();requireLocalInfrastructure(process.env);
if(process.env.BM_ENV!=='development'||process.env.NOTIFICATION_EXTERNAL_ENABLED==='true')throw Error('Review seed requires development and disabled external notification delivery.');
const ids={tenant:'00000000-0000-4000-8000-000000002600',entity:'00000000-0000-4000-8000-000000002601',location:'00000000-0000-4000-8000-000000002602'};
const accounts=[
 {id:'00000000-0000-4000-8000-000000002610',email:'bm026-owner@example.invalid',role:'primary_owner',name:'BM026 Review Owner'},
 {id:'00000000-0000-4000-8000-000000002611',email:'bm026-manager@example.invalid',role:'manager',name:'BM026 Review Manager'},
 {id:'00000000-0000-4000-8000-000000002612',email:'bm026-employee@example.invalid',role:'employee',name:'BM026 Review Employee'},
 {id:'00000000-0000-4000-8000-000000002613',email:'bm026-coworker@example.invalid',role:'employee',name:'BM026 Review Coworker'}
];
const runtime=db.createDatabasePool(process.env.DATABASE_URL),owner=db.createDatabasePool(process.env.MIGRATION_DATABASE_URL),worker=db.createDatabasePool(process.env.WORKER_DATABASE_URL);
const lock=await owner.connect(),sessions=[];
try{
 await lock.query("SELECT pg_advisory_lock(hashtext('bm026-review-seed'))");
 if((await owner.query('SELECT 1 FROM bm.tenants WHERE id<>$1 LIMIT 1',[ids.tenant])).rowCount)throw Error('Review seed requires its isolated BM-026 development database; unrelated tenant data is preserved.');
 if(!(await owner.query('SELECT 1 FROM bm.tenants WHERE id=$1',[ids.tenant])).rowCount)await db.createTenantFoundation(runtime,{
  tenantId:ids.tenant,legalEntityId:ids.entity,locationId:ids.location,tenantName:'Synthetic BM026 Review',legalEntityName:'Synthetic BM026 Entity',locationName:'Synthetic BM026 Station',locationType:'gas_station',timezone:'America/New_York',currency:'USD',currencyPrecision:2,pncWindowCutoff:'22:00:00',businessDayCutoff:'04:00:00'
 });
 const member={},assignment={},sid={};
 for(const a of accounts){
  const existing=(await owner.query('SELECT email FROM bm_auth.users WHERE id=$1',[a.id])).rows[0];
  if(existing&&existing.email!==a.email)throw Error('Synthetic review identity conflicts with retained data.');
  if(!existing)await db.provisionIdentity(runtime,{id:a.id,email:a.email,name:a.name,emailVerified:true});
  const found=(await owner.query('SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2',[ids.tenant,a.id])).rows[0];
  member[a.id]=found?.id??(a.role==='primary_owner'?await db.provisionTenantPrimaryOwner(runtime,ids.tenant,a.id):await db.addTenantMembership(runtime,{tenantId:ids.tenant,actorUserId:accounts[0].id,subjectUserId:a.id,role:a.role,idempotencyKey:`bm026-member-${a.id}`}));
  if(a.role!=='primary_owner')assignment[a.id]=await db.assignLocation(runtime,{tenantId:ids.tenant,actorUserId:accounts[0].id,membershipId:member[a.id],locationId:ids.location,role:a.role,activeFrom:'2020-01-01',idempotencyKey:`bm026-assignment-${a.id}`});
  sid[a.id]=randomUUID();sessions.push(sid[a.id]);
  await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)`,[sid[a.id],a.id,randomUUID(),ids.tenant]);
 }
 await db.delegatePermission(runtime,{tenantId:ids.tenant,actorUserId:accounts[0].id,subjectMembershipId:member[accounts[1].id],grant:{locationId:ids.location,feature:'operations',actions:['view'],fields:['operations.*'],canDelegate:false},idempotencyKey:'bm026-manager-view'});
 const command={sessionId:sid[accounts[0].id],locationId:ids.location,occurredAt:'2026-10-22T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'12500'},notes:'Synthetic BM026 operational review',idempotencyKey:'bm026-review-drop'};
 const drop=await db.createSafeDrop(runtime,command);
 await db.correctSafeDrop(runtime,{...command,recordId:drop.id,expectedVersion:1,amount:{currency:'USD',minorUnits:'12501'},idempotencyKey:'bm026-review-correction'});
 await db.requestOwnAdvance(runtime,{sessionId:sid[accounts[2].id],employeeLocationId:assignment[accounts[2].id],amount:{currency:'USD',minorUnits:'2500'},requestedDate:'2026-10-23',idempotencyKey:'bm026-review-private-advance'});
 if(!(await owner.query('SELECT 1 FROM bm.notification_void_summaries WHERE tenant_id=$1 LIMIT 1',[ids.tenant])).rowCount){
  await owner.query("UPDATE bm.notification_calendars SET next_date='2026-10-21' WHERE tenant_id=$1 AND location_id=$2",[ids.tenant,ids.location]);
  for(let n=0;n<10;n++){const r=await db.scheduleOneVoidSummary(worker);if(r.status==='idle')break;}
 }
 for(let n=0;n<10000;n++){const r=await db.processOneNotificationEvent(worker);if(r.status==='idle')break;if(n===9999)throw Error('Unexpected review outbox backlog.');}
 const capture=createCaptureNotificationTransport({mode:'development',directory:resolve('.local/bm026-deliveries')});
 for(let n=0;n<10000;n++){const r=await processOneNotificationDispatch(worker,capture);if(r.status==='idle')break;if(n===9999)throw Error('Unexpected review delivery backlog.');}
 console.log('BM-026 synthetic review seed ready. Rerun keeps the same business commands, inbox effects and capture receipts.');
 for(const a of accounts)console.log(`${a.role}: ${a.email} (${a.id})`);
 console.log(`Location: ${ids.location}; inbox: http://localhost:${process.env.WEB_PORT}/notifications`);
 console.log('Captured synthetic delivery receipts: .local/bm026-deliveries/*.json');
 console.log('For the supported local OTP capture endpoint, start dev in BM_ENV=test; see docs/acceptance/BM-026.md.');
}finally{
 if(sessions.length)await runtime.query('DELETE FROM bm_auth.sessions WHERE id=ANY($1::uuid[])',[sessions]);
 await lock.query("SELECT pg_advisory_unlock(hashtext('bm026-review-seed'))");lock.release();await Promise.all([runtime.end(),owner.end(),worker.end()]);
}
