import {randomUUID} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {expect,it} from 'vitest';
import * as db from '@bm/database';
import {migrationFixture} from '../support/settings-migration-fixture.js';
import {createPosMigrationTenant} from '../support/pos-migration-fixture.js';
import {createOwnedDatabasePool,endOwnedDatabasePool} from '../support/owned-database-pool.js';
if(existsSync('.env'))process.loadEnvFile('.env');
it('adds discovery atomically, preserves populated 090 facts, denies direct runtime privileges and replays unchanged',async()=>{
 const f=await migrationFixture('091_bm027_report_discovery.sql');expect(f.run().status).toBe(0);
 const tenant=await createPosMigrationTenant(f.runtime,'Synthetic discovery migration');
 const before=await f.fingerprint();
 f.add(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);
 expect((await f.owner.query("SELECT to_regprocedure('bm.reporting_discover(uuid,uuid,uuid,uuid,uuid,integer)') IS NULL absent")).rows[0]?.absent).toBe(true);
 f.add();expect(f.run().status).toBe(0);
 const after=await f.fingerprint();for(const [table,rows]of Object.entries(before))if(table!=='"bm_migrations"."applied"')expect(after[table]).toEqual(rows);
 expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);
 expect(await db.discoverOperationalReports(f.runtime,{sessionId:tenant.owner.sessionId,locationId:tenant.locations[0]})).toEqual({items:[],next_id:null});
 await expect(db.discoverOperationalReports(f.runtime,{sessionId:tenant.owner.sessionId,locationId:randomUUID()})).rejects.toMatchObject({code:'BM404'});
 const catalog=(await f.owner.query("SELECT p.prosecdef,p.proconfig,r.rolname FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner WHERE p.oid='bm.reporting_discover(uuid,uuid,uuid,uuid,uuid,integer)'::regprocedure")).rows[0];
 expect(catalog).toMatchObject({prosecdef:true,proconfig:['search_path=pg_catalog'],rolname:'bm_queue_executor'});
 expect((await f.owner.query("SELECT has_function_privilege('bm_app','bm.reporting_visible_revision(uuid,uuid,uuid)','execute') app,has_function_privilege('bm_worker','bm.reporting_discover(uuid,uuid,uuid,uuid,uuid,integer)','execute') worker")).rows[0]).toEqual({app:false,worker:false});
});
it('keeps genuinely pre-090 restricted revisions quarantined in catalog and history while safe regeneration remains available',async()=>{
 const f=await migrationFixture('090_bm027_authorized_calendar_metadata.sql');expect(f.run().status).toBe(0);
 const tenant=await createPosMigrationTenant(f.runtime,'Synthetic genuine legacy discovery'),loc=tenant.locations[0],user=await db.provisionIdentity(f.runtime,{email:randomUUID()+'@example.invalid',name:'Synthetic legacy manager',emailVerified:true});
 const member=await db.addTenantMembership(f.runtime,{tenantId:tenant.tenantId,actorUserId:tenant.owner.userId,subjectUserId:user,role:'manager',idempotencyKey:randomUUID()});
 await db.assignLocation(f.runtime,{tenantId:tenant.tenantId,actorUserId:tenant.owner.userId,membershipId:member,locationId:loc,role:'manager',activeFrom:'2020-01-01',idempotencyKey:randomUUID()});
 for(const feature of ['operations','financial_reports'] as const)await db.delegatePermission(f.runtime,{tenantId:tenant.tenantId,actorUserId:tenant.owner.userId,subjectMembershipId:member,grant:{locationId:loc,feature,actions:['view','export'],fields:[feature==='financial_reports'?'reports.*':'operations.*'],canDelegate:false},idempotencyKey:randomUUID()});
 const sid=randomUUID();await f.runtime.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)",[sid,user,randomUUID(),tenant.tenantId]);
 const workerUrl=new URL(process.env.TEST_WORKER_DATABASE_URL??'');workerUrl.pathname=new URL(String(f.owner.options.connectionString)).pathname;const worker=createOwnedDatabasePool(workerUrl.toString());
 const publish=async(sessionId:string)=>{const receipt=await db.requestOperationalReport(f.runtime,{sessionId,command:{location_ids:[loc],period:'daily',from_date:'2026-01-01',through_date:'2026-01-01',format:'json'},idempotencyKey:randomUUID()});const claim=await db.claimOperationalReport(worker);expect(claim.job_id).toBe(receipt.operation_id);expect(await db.settleOperationalReport(worker,claim)).toMatchObject({status:'succeeded'});return (await db.readOperationalReport<{report_id:string}>(f.runtime,{sessionId,kind:'status',id:receipt.operation_id})).report_id;};
 try{
  const legacy=await publish(sid),full=await publish(tenant.owner.sessionId),before=(await f.owner.query('SELECT id,summary FROM bm.reporting_revisions ORDER BY id')).rows;
  f.add();expect(f.run().status).toBe(0);
  // The separate preceding test proves runner/fault/replay for 091. Apply its
  // exact transaction here after the genuine populated 089->090 transition.
  await f.owner.query('BEGIN');try{await f.owner.query(readFileSync('packages/database/migrations/091_bm027_report_discovery.sql','utf8'));await f.owner.query('COMMIT');}catch(error){await f.owner.query('ROLLBACK');throw error;}
  expect((await f.owner.query('SELECT id,summary FROM bm.reporting_revisions ORDER BY id')).rows).toEqual(before);
  expect(await db.discoverOperationalReports(f.runtime,{sessionId:sid,locationId:loc})).toEqual({items:[],next_id:null});
  const ownerCatalog=await db.discoverOperationalReports<{id:string}>(f.runtime,{sessionId:tenant.owner.sessionId,locationId:loc});expect(ownerCatalog.items.map(r=>r.id)).toEqual([full]);
  for(const sessionId of [sid,tenant.owner.sessionId])await expect(db.discoverOperationalReports(f.runtime,{sessionId,locationId:loc,anchorId:legacy})).rejects.toMatchObject({code:'BM404'});
  const safe=await publish(sid);expect((await db.discoverOperationalReports<{id:string}>(f.runtime,{sessionId:sid,locationId:loc})).items.map(r=>r.id)).toEqual([safe]);
  expect((await db.discoverOperationalReports<{id:string}>(f.runtime,{sessionId:sid,locationId:loc,anchorId:safe})).items.map(r=>r.id)).toEqual([safe]);
  for(const kind of ['report','rows','inputs'] as const)await expect(db.readOperationalReport(f.runtime,{sessionId:tenant.owner.sessionId,kind,id:legacy})).rejects.toMatchObject({code:'BM404'});
 }finally{await endOwnedDatabasePool(worker);}
});
