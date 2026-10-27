import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {expect,it} from 'vitest';
import * as db from '@bm/database';
import {migrationFixture} from '../support/settings-migration-fixture.js';
import {createPosMigrationTenant} from '../support/pos-migration-fixture.js';
import {createOwnedDatabasePool,endOwnedDatabasePool} from '../support/owned-database-pool.js';
if(existsSync('.env'))process.loadEnvFile('.env');
const head='087_bm027_report_actor_envelope.sql';
it('retains historical actor bytes and fixes future canonical envelopes with populated preservation, fault rollback and replay',async()=>{
 const f=await migrationFixture(head);expect(f.run().status).toBe(0);const tenant=await createPosMigrationTenant(f.runtime,'Synthetic report actor migration');
 const command={location_ids:[tenant.locations[0]],period:'daily' as const,from_date:'2026-01-01',through_date:'2026-01-01',format:'json' as const};
 const first=await db.requestOperationalReport(f.runtime,{sessionId:tenant.owner.sessionId,command,idempotencyKey:randomUUID()});
 const events=()=>f.owner.query("SELECT actor FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='internal.reporting.queued.v1'",[tenant.tenantId,first.operation_id]);
 const initial=(await events()).rows[0]?.actor;expect(initial).toEqual({id:tenant.owner.userId,kind:'user'});
 const before=await f.fingerprint();f.add(true);const failed=f.run();expect(failed.status).not.toBe(0);expect(failed.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);
 f.add();expect(f.run().status).toBe(0);const after=await f.fingerprint();for(const [table,rows]of Object.entries(before))if(table!=='"bm_migrations"."applied"')expect(after[table]).toEqual(rows);expect((await events()).rows[0]?.actor).toEqual(initial);
 expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);
 const second=await db.requestOperationalReport(f.runtime,{sessionId:tenant.owner.sessionId,command,idempotencyKey:randomUUID()});
 expect((await f.owner.query("SELECT actor FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='internal.reporting.queued.v1'",[tenant.tenantId,second.operation_id])).rows[0]?.actor).toEqual({id:tenant.owner.userId,kind:'user',support_grant_id:null});
 const workerUrl=new URL(process.env.TEST_WORKER_DATABASE_URL??'');workerUrl.pathname=new URL(String(f.owner.options.connectionString)).pathname;const worker=createOwnedDatabasePool(workerUrl.toString());
 try{const claim=await db.claimOperationalReport(worker);expect(claim.job_id).toBe(first.operation_id);expect(await db.settleOperationalReport(worker,claim)).toMatchObject({status:'succeeded'});
  const status=await db.readOperationalReport<{report_id:string}>(f.runtime,{sessionId:tenant.owner.sessionId,kind:'status',id:first.operation_id});
  expect((await f.owner.query("SELECT actor FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='report.revision.published.v1'",[tenant.tenantId,status.report_id])).rows[0]?.actor).toEqual({id:tenant.owner.userId,kind:'user',support_grant_id:null});
 }finally{await endOwnedDatabasePool(worker);}
 const security=(await f.owner.query("SELECT pg_get_userbyid(proowner) owner,proconfig,has_function_privilege('public',oid,'EXECUTE') public_execute,has_function_privilege('bm_worker',oid,'EXECUTE') worker_execute FROM pg_proc WHERE oid='bm.reporting_actor_envelope()'::regprocedure")).rows[0];
 expect(security).toEqual({owner:'bm_queue_executor',proconfig:['search_path=pg_catalog'],public_execute:false,worker_execute:false});
 const clean=await migrationFixture(head);clean.add();expect(clean.run().status).toBe(0);const cleanRows=await clean.fingerprint();expect(clean.run().status).toBe(0);expect(await clean.fingerprint()).toEqual(cleanRows);
});
