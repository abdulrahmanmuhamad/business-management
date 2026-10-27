import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {expect,it} from 'vitest';
import * as db from '@bm/database';
import {migrationFixture} from '../support/settings-migration-fixture.js';
import {reconciliationFixture} from '../support/pnc-reconciliation-fixture.js';
import {createOwnedDatabasePool,endOwnedDatabasePool} from '../support/owned-database-pool.js';
if(existsSync('.env'))process.loadEnvFile('.env');
const head='086_bm027_pnc_report_freshness.sql';
it('reproduces 085 cross-business-date PNC freshness; 086 preserves data/ACL, faults atomically and follows the independent epoch',async()=>{
 const f=await migrationFixture(head);expect(f.run().status).toBe(0);
 const workerUrl=new URL(process.env.TEST_WORKER_DATABASE_URL??'');workerUrl.pathname=new URL(String(f.owner.options.connectionString)).pathname;const worker=createOwnedDatabasePool(workerUrl.toString());
 try{
  const start='2026-03-08T03:00:00Z',end='2026-03-09T02:00:00Z',pnc=await reconciliationFixture(f.runtime,f.owner,db,{timezone:'America/New_York',start,end,minor:'255000'});
  await pnc.drop('260000',start);await db.enqueuePncReconciliation(f.runtime,{...pnc.base,windowId:pnc.report.window_id,command:pnc.command(),idempotencyKey:randomUUID()});expect(await db.processOnePncReconciliation(worker)).toMatchObject({status:'succeeded'});
  const request=await db.requestOperationalReport(f.runtime,{sessionId:pnc.sessionId,command:{location_ids:[pnc.location],period:'daily',from_date:'2026-03-07',through_date:'2026-03-07',format:'json'},idempotencyKey:randomUUID()});
  const claim=await db.claimOperationalReport(worker);expect(claim.job_id).toBe(request.operation_id);expect(await db.settleOperationalReport(worker,claim)).toMatchObject({status:'succeeded'});
  const status=await db.readOperationalReport<{report_id:string}>(f.runtime,{sessionId:pnc.sessionId,kind:'status',id:request.operation_id}),read=()=>db.readOperationalReport(f.runtime,{sessionId:pnc.sessionId,kind:'report',id:status.report_id});
  await pnc.drop('1','2026-03-08T06:00:00Z');expect(await read()).toMatchObject({freshness:'current'}); // actual parent defect, not a desired invariant
  expect(await db.readPncComparison(f.runtime,{...pnc.base,kind:'current',recordId:pnc.report.window_id})).toMatchObject({status:'stale'});
  const before=await f.fingerprint(),definition=(await f.owner.query("SELECT pg_get_functiondef('bm.reporting_invalidate()'::regprocedure) definition")).rows[0]?.definition;
  const aclSql="SELECT proowner,proacl,proconfig FROM pg_proc WHERE oid='bm.reporting_invalidate()'::regprocedure",acl=(await f.owner.query(aclSql)).rows;
  f.add(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);expect((await f.owner.query("SELECT pg_get_functiondef('bm.reporting_invalidate()'::regprocedure) definition")).rows[0]?.definition).toBe(definition);
  f.add();expect(f.run().status).toBe(0);const after=await f.fingerprint();for(const [table,rows]of Object.entries(before))if(table!=='"bm_migrations"."applied"')expect(after[table]).toEqual(rows);expect((await f.owner.query(aclSql)).rows).toEqual(acl);
  expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);
  await pnc.drop('1','2026-03-08T07:00:00Z');expect(await read()).toMatchObject({freshness:'revision_pending'});
 }finally{await endOwnedDatabasePool(worker);}
 const clean=await migrationFixture(head);clean.add();expect(clean.run().status).toBe(0);const cleanRows=await clean.fingerprint();expect(clean.run().status).toBe(0);expect(await clean.fingerprint()).toEqual(cleanRows);
});
