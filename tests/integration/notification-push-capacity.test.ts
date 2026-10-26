import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {expect,it} from 'vitest';
import * as db from '@bm/database';
import {migrationFixture} from '../support/settings-migration-fixture.js';
import {createPosMigrationTenant} from '../support/pos-migration-fixture.js';
import {required} from '../support/required-value.js';
if(existsSync('.env'))process.loadEnvFile('.env');
const head='083_bm026_push_binding_capacity.sql';
const command=(endpoint=`https://push.example.invalid/${randomUUID()}`)=>({endpoint,p256dh:'B'.repeat(87),auth:'a'.repeat(22)});
const evidence=(name:string,value:unknown)=>{mkdirSync('.local/bm026-r1',{recursive:true});writeFileSync(`.local/bm026-r1/${name}.json`,JSON.stringify(value,null,2));};
async function subscriptions(f:Awaited<ReturnType<typeof migrationFixture>>,tenant:string){return (await f.owner.query('SELECT * FROM bm.notification_subscriptions WHERE tenant_id=$1 ORDER BY id',[tenant])).rows;}

it('BM-026 R1 executable 082 parent reproduction, populated over-limit preservation, fault rollback, clean migration and replay',async()=>{
 const f=await migrationFixture(head);expect(f.run().status).toBe(0);
 const t=await createPosMigrationTenant(f.runtime,'Synthetic R1 parent'),sid=t.owner.sessionId;
 const bindings=Array.from({length:10},()=>command());
 for(const b of bindings)await db.notificationSubscription(f.runtime,sid,b);
 await db.notificationSubscription(f.runtime,sid,required(bindings[0]),true);
 await db.notificationSubscription(f.runtime,sid,command());
 await db.notificationSubscription(f.runtime,sid,required(bindings[0]));
 expect((await subscriptions(f,t.tenantId)).filter(b=>b.active)).toHaveLength(11);
 evidence('parent-reproduction',{parent:'744247f9eb35c762bc3522fb0a11e03e03364db8',head:'082',steps:['register ten','disable first','register replacement','reactivate first'],active:11});
 const before=await f.fingerprint(),definition=(await f.owner.query("SELECT pg_get_functiondef('bm.notification_subscription(uuid,jsonb,boolean)'::regprocedure) f")).rows[0]?.f;
 f.add(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);
 expect((await f.owner.query("SELECT to_regprocedure('bm.notification_subscription_capacity()') f")).rows[0]?.f).toBeNull();
 expect((await f.owner.query("SELECT pg_get_functiondef('bm.notification_subscription(uuid,jsonb,boolean)'::regprocedure) f")).rows[0]?.f).toBe(definition);
 f.add();expect(f.run().status).toBe(0);const after=await f.fingerprint();
 for(const [table,rows] of Object.entries(before))if(table!=='"bm_migrations"."applied"')expect(after[table]).toEqual(rows);
 expect(after['"bm_migrations"."applied"']).toHaveLength(83);
 expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);
 await db.notificationSubscription(f.runtime,sid,{...required(bindings[0]),auth:'b'.repeat(22)});
 const unchanged=await subscriptions(f,t.tenantId);
 await expect(db.notificationSubscription(f.runtime,sid,command())).rejects.toMatchObject({code:'BM422'});
 expect(await subscriptions(f,t.tenantId)).toEqual(unchanged);
 await db.notificationSubscription(f.runtime,sid,required(bindings[0]),true);
 const atTen=await subscriptions(f,t.tenantId);
 await expect(db.notificationSubscription(f.runtime,sid,required(bindings[0]))).rejects.toMatchObject({code:'BM422'});
 expect(await subscriptions(f,t.tenantId)).toEqual(atTen);
 await db.notificationSubscription(f.runtime,sid,required(bindings[1]),true);
 await db.notificationSubscription(f.runtime,sid,required(bindings[0]));
 expect((await subscriptions(f,t.tenantId)).filter(b=>b.active)).toHaveLength(10);
 const clean=await migrationFixture(head);clean.add();expect(clean.run().status).toBe(0);const cleanAfter=await clean.fingerprint();expect(clean.run().status).toBe(0);expect(await clean.fingerprint()).toEqual(cleanAfter);
 evidence('migration',{faultRollback:true,populatedHistoryUnchanged:true,legacyActive:11,legacyGrowthDenied:true,explicitDisableRecovery:10,cleanApplyReplay:true});
});

it('BM-026 R1 exact regression, active updates/replay, disable/reactivate and failed command/transaction atomicity',async()=>{
 const f=await migrationFixture(head);f.add();expect(f.run().status).toBe(0);
 const t=await createPosMigrationTenant(f.runtime,'Synthetic R1 lifecycle'),sid=t.owner.sessionId;
 const bindings=Array.from({length:10},()=>command());for(const b of bindings)await db.notificationSubscription(f.runtime,sid,b);
 await db.notificationSubscription(f.runtime,sid,required(bindings[0]),true);const replacement=command();await db.notificationSubscription(f.runtime,sid,replacement);
 const before=await subscriptions(f,t.tenantId);
 await expect(db.notificationSubscription(f.runtime,sid,{...required(bindings[0]),auth:'c'.repeat(22)})).rejects.toMatchObject({code:'BM422'});
 expect(await subscriptions(f,t.tenantId)).toEqual(before);
 const updated={...replacement,auth:'d'.repeat(22)};expect(await db.notificationSubscription(f.runtime,sid,updated)).toEqual({active:true});
 const replay=await subscriptions(f,t.tenantId);await db.notificationSubscription(f.runtime,sid,updated);expect(await subscriptions(f,t.tenantId)).toEqual(replay);
 await db.notificationSubscription(f.runtime,sid,replacement,true);await db.notificationSubscription(f.runtime,sid,required(bindings[0]));
 expect((await subscriptions(f,t.tenantId)).filter(b=>b.active)).toHaveLength(10);
 await db.notificationSubscription(f.runtime,sid,required(bindings[1]),true);
 const rollbackBefore=await subscriptions(f,t.tenantId),c=await f.runtime.connect();
 try{await c.query('BEGIN');await c.query('SET LOCAL ROLE bm_app');await c.query('SELECT bm.notification_subscription($1,$2,false)',[sid,command()]);await expect(c.query('SELECT 1/0')).rejects.toMatchObject({code:'22012'});}finally{await c.query('ROLLBACK');c.release();}
 expect(await subscriptions(f,t.tenantId)).toEqual(rollbackBefore);
 // Exercise table-boundary enforcement independently of the public command.
 const inactive=required((await subscriptions(f,t.tenantId)).find(b=>!b.active));
 await db.notificationSubscription(f.runtime,sid,command());const boundaryBefore=await subscriptions(f,t.tenantId);
 await expect(f.owner.query('UPDATE bm.notification_subscriptions SET active=true,auth=$2 WHERE id=$1',[inactive.id,'x'.repeat(22)])).rejects.toMatchObject({code:'BM422'});
 expect(await subscriptions(f,t.tenantId)).toEqual(boundaryBefore);
 await db.notificationSubscription(f.runtime,sid,required(bindings[2]),true);
 const fixed=await f.runtime.connect();try{await fixed.query('BEGIN ISOLATION LEVEL REPEATABLE READ');await fixed.query('SET LOCAL ROLE bm_app');await expect(fixed.query('SELECT bm.notification_subscription($1,$2,false)',[sid,command()])).rejects.toMatchObject({code:'BM409'});}finally{await fixed.query('ROLLBACK');fixed.release();}
 evidence('lifecycle',{eleventhRejected:true,activeUpdateReplay:true,disableReactivate:true,commandRollback:true,transactionRollback:true,tableBoundary:true,fixedSnapshotGrowthDenied:true});
});

it('BM-026 R1 genuine competing registration/reactivation sessions serialize the last recipient slot; other scopes proceed',async()=>{
 const f=await migrationFixture(head);f.add();expect(f.run().status).toBe(0);const proof=[];
 for(const mode of ['register/register','register/reactivate','reactivate/reactivate']){
  const t=await createPosMigrationTenant(f.runtime,`Synthetic R1 ${mode.replaceAll('/','-')}`),sid=t.owner.sessionId;
  const a=command(),b=command();
  if(mode.startsWith('reactivate')){await db.notificationSubscription(f.runtime,sid,a);await db.notificationSubscription(f.runtime,sid,a,true);}
  if(mode.endsWith('reactivate')){await db.notificationSubscription(f.runtime,sid,b);await db.notificationSubscription(f.runtime,sid,b,true);}
  for(let i=0;i<9;i++)await db.notificationSubscription(f.runtime,sid,command());
  const user=await db.provisionIdentity(f.runtime,{email:`r1-${randomUUID()}@example.invalid`,name:'Synthetic other recipient',emailVerified:true});
  await db.addTenantMembership(f.runtime,{tenantId:t.tenantId,actorUserId:t.owner.userId,subjectUserId:user,role:'employee',idempotencyKey:randomUUID()});
  const otherSid=randomUUID();await f.runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)",[otherSid,user,randomUUID(),t.tenantId]);
  const foreign=await createPosMigrationTenant(f.runtime,'Synthetic R1 foreign');
  const c1=await f.runtime.connect(),c2=await f.runtime.connect();let pending:Promise<unknown>|undefined;
  try{
   await c1.query('BEGIN');await c1.query('SET LOCAL ROLE bm_app');await c2.query('BEGIN');await c2.query('SET LOCAL ROLE bm_app');
   const pid1=required((await c1.query('SELECT pg_backend_pid() pid')).rows[0]).pid as number,pid2=required((await c2.query('SELECT pg_backend_pid() pid')).rows[0]).pid as number;
   await c1.query('SELECT bm.notification_subscription($1,$2,false)',[sid,a]);
   pending=c2.query('SELECT bm.notification_subscription($1,$2,false)',[sid,b]).then(()=>({code:'unexpected-success'}),(e:unknown)=>({code:(e as {code:string}).code}));
   await expect.poll(async()=>required((await f.owner.query('SELECT $1::int=ANY(pg_blocking_pids($2)) blocked',[pid1,pid2])).rows[0]).blocked).toBe(true);
   // Both a second recipient in this tenant and a foreign tenant must progress while c1 holds its slot.
   await db.notificationSubscription(f.runtime,otherSid,command());await db.notificationSubscription(f.runtime,foreign.owner.sessionId,command());
   await c1.query('COMMIT');expect(await pending).toEqual({code:'BM422'});await c2.query('ROLLBACK');
   const rows=await subscriptions(f,t.tenantId),member=required(rows.find(r=>r.endpoint===a.endpoint)).recipient_id;
   expect(rows.filter(r=>r.recipient_id===member&&r.active)).toHaveLength(10);
   const loser=rows.find(r=>r.endpoint===b.endpoint);if(mode.endsWith('reactivate'))expect(loser).toMatchObject({active:false,auth:b.auth});else expect(loser).toBeUndefined();
   proof.push({mode,pid1,pid2,observedBlocking:true,winner:'committed',loser:'BM422',active:10,otherRecipientAndTenantProgress:true});
  }finally{await c1.query('ROLLBACK');await c2.query('ROLLBACK');await pending;c1.release();c2.release();}
 }
 evidence('concurrency',proof);
});

it('BM-026 R1 real ACL, ownership, tenant/recipient isolation and revoked-authority denial leave bindings unchanged',async()=>{
 const f=await migrationFixture(head);f.add();expect(f.run().status).toBe(0);
 const t=await createPosMigrationTenant(f.runtime,'Synthetic R1 security'),foreign=await createPosMigrationTenant(f.runtime,'Synthetic R1 security foreign'),b=command();
 await db.notificationSubscription(f.runtime,t.owner.sessionId,b);const before=await subscriptions(f,t.tenantId);
 await expect(db.notificationSubscription(f.runtime,foreign.owner.sessionId,b)).rejects.toMatchObject({code:'BM409'});
 await db.notificationSubscription(f.runtime,foreign.owner.sessionId,b,true);expect(await subscriptions(f,t.tenantId)).toEqual(before);
 const user=await db.provisionIdentity(f.runtime,{email:`r1-security-${randomUUID()}@example.invalid`,name:'Synthetic revocable employee',emailVerified:true});
 const member=await db.addTenantMembership(f.runtime,{tenantId:t.tenantId,actorUserId:t.owner.userId,subjectUserId:user,role:'employee',idempotencyKey:randomUUID()});
 const sid=randomUUID();await f.runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)",[sid,user,randomUUID(),t.tenantId]);
 await expect(db.notificationSubscription(f.runtime,sid,b)).rejects.toMatchObject({code:'BM409'});
 await db.notificationSubscription(f.runtime,sid,b,true);expect(await subscriptions(f,t.tenantId)).toEqual(before);
 const own=command();await db.notificationSubscription(f.runtime,sid,own);await db.notificationSubscription(f.runtime,sid,own,true);const revokedBefore=await subscriptions(f,t.tenantId);
 await f.owner.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[t.tenantId,member]);
 await expect(db.notificationSubscription(f.runtime,sid,own)).rejects.toMatchObject({code:'BM404'});
 await expect(db.notificationSubscription(f.runtime,sid,own,true)).rejects.toMatchObject({code:'BM404'});expect(await subscriptions(f,t.tenantId)).toEqual(revokedBefore);
 const acl=required((await f.owner.query(`SELECT pg_get_userbyid(p.proowner) owner,p.prosecdef,p.proconfig,
 has_function_privilege('bm_app',p.oid,'EXECUTE') app,has_function_privilege('bm_worker',p.oid,'EXECUTE') worker,
 EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') public
 FROM pg_proc p WHERE p.oid='bm.notification_subscription_capacity()'::regprocedure`)).rows[0]);
 expect(acl).toEqual({owner:'bm_queue_executor',prosecdef:true,proconfig:['search_path=pg_catalog'],app:false,worker:false,public:false});
 const c=await f.runtime.connect();try{for(const sql of ['SELECT * FROM bm.notification_subscriptions','UPDATE bm.notification_subscriptions SET active=false','SELECT bm.notification_subscription_capacity()']){await c.query('BEGIN');await c.query('SET LOCAL ROLE bm_app');await expect(c.query(sql)).rejects.toMatchObject({code:'42501'});await c.query('ROLLBACK');}}finally{await c.query('ROLLBACK');c.release();}
 const workerUrl=new URL(process.env.TEST_WORKER_DATABASE_URL??'');workerUrl.pathname='/'+String(required((await f.owner.query('SELECT current_database() name')).rows[0]).name);
 const worker=db.createDatabasePool(workerUrl.toString());try{await db.withWorkerTransaction(worker,async client=>{await expect(client.query('SELECT bm.notification_subscription($1,$2,false)',[foreign.owner.sessionId,command()])).rejects.toMatchObject({code:'42501'});});}finally{await worker.end();}
 evidence('security',{acl,crossTenantClaimDenied:true,crossTenantDisableNoEffect:true,revokedRegisterAndDisableDenied:true,directTableAndTriggerDenied:true});
});
