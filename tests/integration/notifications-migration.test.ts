import {required} from '../support/required-value.js';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {expect,it} from 'vitest';
import * as db from '@bm/database';
import {migrationFixture} from '../support/settings-migration-fixture.js';
import {createPosMigrationTenant} from '../support/pos-migration-fixture.js';
if(existsSync('.env'))process.loadEnvFile('.env');
it('MG-07 populated 079 upgrade preserves history, fault rolls back transaction, clean apply/replay, ACL/RLS and natural inbox plan',async()=>{
 const f=await migrationFixture('080_bm026_notifications.sql');expect(f.run().status).toBe(0);
 const t=await createPosMigrationTenant(f.runtime,'Synthetic MG07 populated');
 await db.createSafeDrop(f.runtime,{sessionId:t.owner.sessionId,locationId:t.locations[0],occurredAt:'2026-01-10T12:00:00Z',category:'Reg Safe',pncMachineId:null,amount:{currency:'USD',minorUnits:'1234'},idempotencyKey:randomUUID()});
 const before=await f.fingerprint();f.add(true);const failed=f.run();expect(failed.status).not.toBe(0);expect(failed.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);
 expect((await f.owner.query("SELECT to_regclass('bm.notification_inbox') t")).rows[0]?.t).toBeNull();
 f.add();expect(f.run().status).toBe(0);const after=await f.fingerprint();
 for(const [table,rows] of Object.entries(before))if(table!=='"bm_migrations"."applied"')expect(after[table]).toEqual(rows);
 expect(after['"bm_migrations"."applied"']).toHaveLength(80);expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);
 const tables=await f.owner.query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
 has_table_privilege('bm_app',c.oid,'SELECT,INSERT,UPDATE,DELETE') app,
 has_table_privilege('bm_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE') worker
 FROM pg_class c WHERE c.relnamespace='bm'::regnamespace AND c.relkind='r' AND c.relname LIKE 'notification_%' ORDER BY c.relname`);
 expect(tables.rows).toHaveLength(8);for(const row of tables.rows)expect(row).toMatchObject({relrowsecurity:true,relforcerowsecurity:true,app:false,worker:false});
 const functions=await f.owner.query(`SELECT p.proname,pg_get_userbyid(p.proowner) owner,p.proconfig,
 EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') public
 FROM pg_proc p WHERE p.pronamespace='bm'::regnamespace AND p.proname LIKE 'notification_%'`);
 expect(functions.rows.length).toBeGreaterThan(15);for(const row of functions.rows)expect(row).toMatchObject({owner:'bm_queue_executor',proconfig:['search_path=pg_catalog'],public:false});
 const member=required((await f.owner.query('SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2',[t.tenantId,t.owner.userId])).rows[0]).id as string;
 await f.owner.query(`INSERT INTO bm.notification_inbox(tenant_id,recipient_id,location_id,source_key,kind,target_type,target_id,actor,sequence)
  SELECT $1,$2,$3,'plan:'||n,'source_failure','candidate',gen_random_uuid(),'{}'::jsonb,n FROM generate_series(1,10000) n`,[t.tenantId,member,t.locations[0]]);
 await f.owner.query('ANALYZE bm.notification_inbox');
 const plan=await f.owner.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT id FROM bm.notification_inbox WHERE tenant_id=$1 AND recipient_id=$2 AND sequence<=1000000000 ORDER BY sequence DESC LIMIT 21`,[t.tenantId,member]);
 const text=JSON.stringify(plan.rows);expect(text).toMatch(/notification_personal_page|notification_inbox_tenant_id_recipient_id_sequence_key/u);expect(text).not.toContain('Seq Scan');
 const root=plan.rows[0]?.['QUERY PLAN'][0].Plan;expect(root['Node Type']).toBe('Limit');expect(root['Actual Rows']).toBe(21);expect(root.Plans[0]['Actual Rows']).toBe(21);expect(root['Shared Hit Blocks']+root['Shared Read Blocks']).toBeLessThan(100);
 mkdirSync('.local/bm026-evidence',{recursive:true});writeFileSync('.local/bm026-evidence/inbox-plan.json',JSON.stringify(plan.rows,null,2));
 const client=await f.runtime.connect();try{await client.query('BEGIN');await client.query('SET LOCAL ROLE bm_app');await expect(client.query('SELECT * FROM bm.notification_inbox')).rejects.toMatchObject({code:'42501'});}finally{await client.query('ROLLBACK');client.release();}
},20000);
it('082 preserves inbox/attempt/accepted/unknown history, suppresses only queued source/channel duplicates, rolls back faults and replays cleanly',async()=>{
 const f=await migrationFixture('082_bm026_canonical_notice_dedup.sql');expect(f.run().status).toBe(0);
 const t=await createPosMigrationTenant(f.runtime,'Synthetic canonical dedup upgrade'),member=required((await f.owner.query('SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2',[t.tenantId,t.owner.userId])).rows[0]).id as string;
 const expected=new Map<string,string>();let sequence=0;
 for(const existing of ['queued','accepted','unknown']){
  const event=randomUUID();await f.owner.query(`INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,actor,payload)
   VALUES($1,$2,$3,'foundation_counter',$4,1,'internal.foundation.test.v1',jsonb_build_object('id',$5::text,'kind','user'),'{}')`,[t.tenantId,event,t.locations[0],randomUUID(),t.owner.userId]);
  for(const kind of ['correction','fuel_issue']){
   const notification=randomUUID(),dispatch=randomUUID(),status=kind==='correction'?existing:'queued';sequence++;
   await f.owner.query(`INSERT INTO bm.notification_inbox(tenant_id,id,sequence,recipient_id,location_id,source_key,event_id,kind,target_type,target_id,actor)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'fuel',$9,jsonb_build_object('id',$10::text,'kind','user'))`,[t.tenantId,notification,sequence,member,t.locations[0],`legacy-${existing}-${kind}`,event,kind,randomUUID(),t.owner.userId]);
   await f.owner.query(`INSERT INTO bm.notification_dispatches(tenant_id,id,notification_id,channel,status,attempts,outcome_code)
    VALUES($1,$2,$3,'email',$4,$5,$6)`,[t.tenantId,dispatch,notification,status,status==='queued'?0:1,status==='queued'?null:status]);
   if(status!=='queued')await f.owner.query(`INSERT INTO bm.notification_attempts(tenant_id,dispatch_id,attempt,lease_token,worker_principal,outcome)
    VALUES($1,$2,1,$3,'bm_test_worker_runtime',$4)`,[t.tenantId,dispatch,randomUUID(),status]);
   expected.set(dispatch,existing==='queued'?(kind==='fuel_issue'?'queued':'suppressed'):(kind==='correction'?existing:'suppressed'));
  }
 }
 const before=await f.fingerprint(),definition=required((await f.owner.query("SELECT pg_get_functiondef('bm.notification_process_event()'::regprocedure) f")).rows[0]).f;
 f.add(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);
 expect(required((await f.owner.query("SELECT pg_get_functiondef('bm.notification_process_event()'::regprocedure) f")).rows[0]).f).toBe(definition);
 f.add();expect(f.run().status).toBe(0);const after=await f.fingerprint();
 for(const [table,rows] of Object.entries(before))if(!['"bm_migrations"."applied"','"bm"."notification_dispatches"'].includes(table))expect(after[table]).toEqual(rows);
 const rows=(await f.owner.query('SELECT id,status,outcome_code,attempts FROM bm.notification_dispatches WHERE tenant_id=$1',[t.tenantId])).rows;
 expect(rows).toHaveLength(6);for(const row of rows){expect(row.status).toBe(expected.get(row.id as string));if(row.status==='suppressed'){expect(row.outcome_code).toBe('DUPLICATE_SOURCE');expect(row.attempts).toBe(0);}}
 expect(after['"bm"."notification_inbox"']).toHaveLength(6);expect(after['"bm"."notification_attempts"']).toHaveLength(2);
 expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);expect(after['"bm_migrations"."applied"']).toHaveLength(82);
},20000);
it('081 upgrades populated push receipts without resetting review data; orphan quota cleanup, future logout, fault rollback and replay are atomic',async()=>{
 const f=await migrationFixture('081_bm026_push_session_detach.sql');expect(f.run().status).toBe(0);
 const t=await createPosMigrationTenant(f.runtime,'Synthetic push detach upgrade'),member=required((await f.owner.query('SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2',[t.tenantId,t.owner.userId])).rows[0]).id as string;
 const sid=randomUUID();await f.runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)`,[sid,t.owner.userId,randomUUID(),t.tenantId]);
 const endpoint=`https://push.example.invalid/${randomUUID()}`;
 await db.notificationSubscription(f.runtime,sid,{endpoint,p256dh:'B'.repeat(87),auth:'a'.repeat(22)});
 const sub=required((await f.owner.query('SELECT id FROM bm.notification_subscriptions WHERE endpoint=$1',[endpoint])).rows[0]).id as string;
 const notification=randomUUID(),dispatch=randomUUID();
 await f.owner.query(`INSERT INTO bm.notification_inbox(tenant_id,id,sequence,recipient_id,location_id,source_key,kind,target_type,target_id,actor)
  VALUES($1,$2,1,$3,$4,'migration81','source_failure','candidate',$5,jsonb_build_object('id',$6::text,'kind','user'))`,[t.tenantId,notification,member,t.locations[0],randomUUID(),t.owner.userId]);
 await f.owner.query("INSERT INTO bm.notification_dispatches(tenant_id,id,notification_id,channel,subscription_id) VALUES($1,$2,$3,'push',$4)",[t.tenantId,dispatch,notification,sub]);
 await f.runtime.query('DELETE FROM bm_auth.sessions WHERE id=$1',[sid]);
 expect((await f.owner.query('SELECT session_id,active FROM bm.notification_subscriptions WHERE id=$1',[sub])).rows[0]).toEqual({session_id:null,active:true});
 const before=await f.fingerprint();f.add(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);
 expect((await f.owner.query("SELECT to_regprocedure('bm.notification_subscription_detach()') f")).rows[0]?.f).toBeNull();
 f.add();expect(f.run().status).toBe(0);const after=await f.fingerprint();
 for(const [table,rows] of Object.entries(before))if(!['"bm_migrations"."applied"','"bm"."notification_subscriptions"'].includes(table))expect(after[table]).toEqual(rows);
 expect((await f.owner.query('SELECT session_id,active FROM bm.notification_subscriptions WHERE id=$1',[sub])).rows[0]).toEqual({session_id:null,active:false});
 expect((await f.owner.query('SELECT subscription_id,status FROM bm.notification_dispatches WHERE id=$1',[dispatch])).rows[0]).toEqual({subscription_id:sub,status:'queued'});
 const acl=required((await f.owner.query(`SELECT pg_get_userbyid(p.proowner) owner,p.prosecdef,p.proconfig,
 has_function_privilege('bm_app',p.oid,'EXECUTE') app,has_function_privilege('bm_worker',p.oid,'EXECUTE') worker,
 EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') public
 FROM pg_proc p WHERE p.oid='bm.notification_subscription_detach()'::regprocedure`)).rows[0]);
 expect(acl).toEqual({owner:'bm_queue_executor',prosecdef:true,proconfig:['search_path=pg_catalog'],app:false,worker:false,public:false});
 const nextEndpoint=`https://push.example.invalid/${randomUUID()}`;await db.notificationSubscription(f.runtime,t.owner.sessionId,{endpoint:nextEndpoint,p256dh:'B'.repeat(87),auth:'a'.repeat(22)});
 await f.runtime.query('DELETE FROM bm_auth.sessions WHERE id=$1',[t.owner.sessionId]);
 expect((await f.owner.query('SELECT session_id,active FROM bm.notification_subscriptions WHERE endpoint=$1',[nextEndpoint])).rows[0]).toEqual({session_id:null,active:false});
 const final=await f.fingerprint();expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(final);expect(final['"bm_migrations"."applied"']).toHaveLength(81);
},20000);
