import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';
import * as db from '@bm/database';
import {migrationFixture} from '../support/settings-migration-fixture.js';
import {createPosMigrationTenant,createPosMigrationEvidence} from '../support/pos-migration-fixture.js';
import {createOwnedDatabasePool,endOwnedDatabasePool} from '../support/owned-database-pool.js';

const head='098_bounded_report_notification_target.sql';
type Fixture=Awaited<ReturnType<typeof migrationFixture>>;
type Tenant=Awaited<ReturnType<typeof createPosMigrationTenant>>;
function workerFor(f:Fixture){const url=new URL(process.env.TEST_WORKER_DATABASE_URL??'');url.pathname=new URL(String(f.owner.options.connectionString)).pathname;return createOwnedDatabasePool(url.toString());}
async function manager(f:Fixture,t:Tenant){
 const user=await db.provisionIdentity(f.runtime,{email:randomUUID()+'@example.invalid',name:'Synthetic notice manager',emailVerified:true});
 const member=await db.addTenantMembership(f.runtime,{tenantId:t.tenantId,actorUserId:t.owner.userId,subjectUserId:user,role:'manager',idempotencyKey:randomUUID()});
 await db.assignLocation(f.runtime,{tenantId:t.tenantId,actorUserId:t.owner.userId,membershipId:member,locationId:t.locations[0],role:'manager',activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
 let reportGrant='';for(const feature of ['operations','financial_reports'] as const){const grant=await db.delegatePermission(f.runtime,{tenantId:t.tenantId,actorUserId:t.owner.userId,subjectMembershipId:member,grant:{locationId:t.locations[0],feature,actions:['view','export'],fields:[feature==='financial_reports'?'reports.*':'operations.*'],canDelegate:false},idempotencyKey:randomUUID()});if(feature==='financial_reports')reportGrant=grant;}
 const sid=randomUUID();await f.runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)",[sid,user,randomUUID(),t.tenantId]);return{sid,member,reportGrant};
}
async function publish(f:Fixture,worker:db.DatabasePool,sid:string,loc:string){
 const receipt=await db.requestOperationalReport(f.runtime,{sessionId:sid,command:{location_ids:[loc],period:'daily',from_date:'2026-01-01',through_date:'2026-01-01',format:'json'},idempotencyKey:randomUUID()});
 expect(await db.processOneOperationalReport(worker)).toMatchObject({status:'succeeded'});
 return (await db.readOperationalReport<{report_id:string}>(f.runtime,{sessionId:sid,kind:'status',id:receipt.operation_id})).report_id;
}
async function allowed(f:Fixture,t:Tenant,member:string,report:string){return (await f.owner.query("SELECT bm.notification_allowed(jsonb_populate_record(NULL::bm.notification_inbox,jsonb_build_object('tenant_id',$1::uuid,'recipient_id',$2::uuid,'location_id',$3::uuid,'kind','report_revision','target_type','report','target_id',$4::uuid))) allowed",[t.tenantId,member,t.locations[0],report])).rows[0]?.allowed as boolean;}
const identity=(f:Fixture)=>f.owner.query("SELECT proowner,proacl,proconfig,provolatile,prosecdef FROM pg_proc WHERE oid='bm.notification_allowed(bm.notification_inbox)'::regprocedure").then(r=>r.rows);

it('098 preserves populated records and exact recipient decisions, rolls back faults and replays without changing private privileges',async()=>{
 const f=await migrationFixture(head);expect(f.run().status).toBe(0);const worker=workerFor(f);
 try{
  const t=await createPosMigrationTenant(f.runtime,'Synthetic bounded notice target'),m=await manager(f,t),foreign=await createPosMigrationTenant(f.runtime,'Synthetic unrelated notice tenant');
  await db.createSafeDrop(f.runtime,{sessionId:t.owner.sessionId,locationId:t.locations[0],occurredAt:'2026-01-01T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'321'},idempotencyKey:randomUUID()});
  const evidence=await createPosMigrationEvidence(f.owner,t,t.locations[0]);await db.submitPosReport(f.runtime,{sessionId:t.owner.sessionId,locationId:t.locations[0],business_date:'2026-01-01',shift_assignment_id:null,evidence_id:evidence,evidence_version:1,override_note:'Synthetic preserved evidence reference',idempotencyKey:randomUUID()});
  const restricted=await publish(f,worker,m.sid,t.locations[0]),full=await publish(f,worker,t.owner.sessionId,t.locations[0]);
  const owner=(await f.owner.query('SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2',[t.tenantId,t.owner.userId])).rows[0]?.id as string;
  const outsider=(await f.owner.query('SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2',[foreign.tenantId,foreign.owner.userId])).rows[0]?.id as string;
  const ids=[restricted,full,randomUUID()],members=[owner,m.member,outsider];
  const matrix=async()=>Promise.all(ids.flatMap(id=>members.map(member=>allowed(f,t,member,id))));
  const decisions=await matrix();expect(decisions).toEqual([true,true,false,true,false,false,false,false,false]);
  const before=await f.fingerprint(),security=await identity(f),definition=(await f.owner.query("SELECT pg_get_functiondef('bm.notification_allowed(bm.notification_inbox)'::regprocedure) definition")).rows;
  f.add(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);expect(await identity(f)).toEqual(security);expect((await f.owner.query("SELECT pg_get_functiondef('bm.notification_allowed(bm.notification_inbox)'::regprocedure) definition")).rows).toEqual(definition);
  f.add();expect(f.run().status).toBe(0);expect(await identity(f)).toEqual(security);expect(await matrix()).toEqual(decisions);
  const after=await f.fingerprint();for(const[table,rows]of Object.entries(before))if(table!=='"bm_migrations"."applied"')expect(after[table]).toEqual(rows);
  expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);
  expect((await f.owner.query("SELECT has_function_privilege('bm_app','bm.notification_allowed(bm.notification_inbox)','EXECUTE') app,has_function_privilege('bm_worker','bm.notification_allowed(bm.notification_inbox)','EXECUTE') worker")).rows[0]).toEqual({app:false,worker:false});
  await db.revokePermission(f.runtime,{tenantId:t.tenantId,actorUserId:t.owner.userId,grantId:m.reportGrant,expectedVersion:1,idempotencyKey:randomUUID()});
  expect(await allowed(f,t,m.member,restricted)).toBe(false);expect(await allowed(f,t,owner,full)).toBe(true);
 }finally{await endOwnedDatabasePool(worker);}
});

it('retains pre-090 restricted-history quarantine while current safe notices still reach only authorized recipients',async()=>{
 const f=await migrationFixture('090_bm027_authorized_calendar_metadata.sql');expect(f.run().status).toBe(0);const worker=workerFor(f);
 try{
  const t=await createPosMigrationTenant(f.runtime,'Synthetic legacy notice boundary'),m=await manager(f,t);
  const legacy=await publish(f,worker,m.sid,t.locations[0]),full=await publish(f,worker,t.owner.sessionId,t.locations[0]);
  f.add();expect(f.run().status).toBe(0);
  const before=(await f.owner.query('SELECT id,summary FROM bm.reporting_revisions ORDER BY id')).rows;
  // Runner/fault/replay at097→098 is covered above. Here apply the exact helper
  // repair after a genuine populated089→090 transition, keeping legacy facts.
  await f.owner.query('BEGIN');try{await f.owner.query(readFileSync('packages/database/migrations/'+head,'utf8'));await f.owner.query('COMMIT');}catch(error){await f.owner.query('ROLLBACK');throw error;}
  expect((await f.owner.query('SELECT id,summary FROM bm.reporting_revisions ORDER BY id')).rows).toEqual(before);
  expect(await allowed(f,t,m.member,legacy)).toBe(false);
  for(const sid of [m.sid,t.owner.sessionId])await expect(db.readOperationalReport(f.runtime,{sessionId:sid,kind:'report',id:legacy})).rejects.toMatchObject({code:'BM404'});
  const safe=await publish(f,worker,m.sid,t.locations[0]);expect(await allowed(f,t,m.member,safe)).toBe(true);
  for(let n=0;n<100;n++){if((await db.processOneNotificationEvent(worker)).status==='idle')break;if(n===99)throw Error('Synthetic notice backlog did not converge');}
  const notices=(await f.owner.query("SELECT target_id,recipient_id FROM bm.notification_inbox WHERE tenant_id=$1 AND kind='report_revision' AND target_id=ANY($2::uuid[])",[t.tenantId,[legacy,full,safe]])).rows;
  expect(notices.some(n=>n.target_id===legacy)).toBe(false);expect(notices.some(n=>n.target_id===safe&&n.recipient_id===m.member)).toBe(true);expect(notices.some(n=>n.target_id===full&&n.recipient_id===m.member)).toBe(false);
 }finally{await endOwnedDatabasePool(worker);}
});
