import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {expect,it} from 'vitest';
import * as db from '@bm/database';
import {migrationFixture} from '../support/settings-migration-fixture.js';
import {createPosMigrationTenant} from '../support/pos-migration-fixture.js';
import {createOwnedDatabasePool,endOwnedDatabasePool} from '../support/owned-database-pool.js';
if(existsSync('.env'))process.loadEnvFile('.env');
const head='088_bm027_support_payroll_fields.sql';
it('reproduces the legacy literal-star projection, preserves all rows through rollback/upgrade and fences accepted old Payroll scope',async()=>{
 const f=await migrationFixture(head);expect(f.run().status).toBe(0);const tenant=await createPosMigrationTenant(f.runtime,'Synthetic reporting public fields');
 const user=await db.provisionIdentity(f.runtime,{email:`report-field-${randomUUID()}@example.invalid`,name:'Synthetic support field actor',emailVerified:true});await f.owner.query('INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)',[user]);const sid=randomUUID();
 await f.runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour','passkey',clock_timestamp(),$4)`,[sid,user,randomUUID(),tenant.tenantId]);
 const startsAt=new Date(Date.now()-60000).toISOString(),endsAt=new Date(Date.now()+3600000).toISOString(),recordTypes=['operations','reports','payroll'] as const,actions=['view'] as const,fields=['operations.*','reports.*','*'];
 const requested=await db.requestSupportGrant(f.runtime,{sessionId:sid,administratorId:user,locationIds:[tenant.locations[0]],mode:'READ_ONLY',recordTypes,actions,fields,startsAt,endsAt,idempotencyKey:randomUUID()});
 const grant=await db.approveOrExtendSupportGrant(f.runtime,{sessionId:tenant.owner.sessionId,grantId:requested.id,expectedVersion:requested.version,mode:'READ_ONLY',recordTypes,actions,fields,startsAt,endsAt,idempotencyKey:randomUUID()});await f.runtime.query('UPDATE bm_auth.sessions SET selected_support_grant_id=$2 WHERE id=$1',[sid,grant.id]);
 const scope={sessionId:sid,supportGrantId:grant.id},command={location_ids:[tenant.locations[0]],period:'daily' as const,from_date:'2026-01-01',through_date:'2026-01-01',format:'json' as const},first=await db.requestOperationalReport(f.runtime,{...scope,command,idempotencyKey:randomUUID()});
 const privateScope=async(id:string)=>(await f.owner.query('SELECT s.scope FROM bm.reporting_requests q JOIN bm.reporting_series s ON s.tenant_id=q.tenant_id AND s.id=q.series_id WHERE q.id=$1',[id])).rows[0]?.scope;
 expect((await privateScope(first.operation_id))[tenant.locations[0]].payroll).toBe(true); // parent defect
 const before=await f.fingerprint(),aclSql="SELECT proowner,proacl,proconfig FROM pg_proc WHERE oid='bm.reporting_context(uuid,uuid,uuid,boolean)'::regprocedure",acl=(await f.owner.query(aclSql)).rows;
 f.add(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);expect((await f.owner.query(aclSql)).rows).toEqual(acl);
 f.add();expect(f.run().status).toBe(0);const after=await f.fingerprint();for(const [table,rows]of Object.entries(before))if(table!=='"bm_migrations"."applied"')expect(after[table]).toEqual(rows);expect((await f.owner.query(aclSql)).rows).toEqual(acl);expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);
 const second=await db.requestOperationalReport(f.runtime,{...scope,command,idempotencyKey:randomUUID()});expect((await privateScope(second.operation_id))[tenant.locations[0]].payroll).toBe(false);
 const workerUrl=new URL(process.env.TEST_WORKER_DATABASE_URL??'');workerUrl.pathname=new URL(String(f.owner.options.connectionString)).pathname;const worker=createOwnedDatabasePool(workerUrl.toString());
 try{
  const oldClaim=await db.claimOperationalReport(worker);expect(oldClaim.job_id).toBe(first.operation_id);expect(await db.settleOperationalReport(worker,oldClaim)).toMatchObject({status:'quarantined'});
  await expect(db.readOperationalReport(f.runtime,{...scope,kind:'status',id:first.operation_id})).rejects.toMatchObject({code:'BM404'});
  const claim=await db.claimOperationalReport(worker);expect(claim.job_id).toBe(second.operation_id);expect(await db.settleOperationalReport(worker,claim)).toMatchObject({status:'succeeded'});
  const status=await db.readOperationalReport<{report_id:string}>(f.runtime,{...scope,kind:'status',id:second.operation_id});expect((await db.readOperationalReport<{items:unknown[]}>(f.runtime,{...scope,kind:'rows',id:status.report_id})).items[0]).toMatchObject({payouts:{scope:'non_payroll_only',payroll:null}});
 }finally{await endOwnedDatabasePool(worker);}
 const clean=await migrationFixture(head);clean.add();expect(clean.run().status).toBe(0);const cleanRows=await clean.fingerprint();expect(clean.run().status).toBe(0);expect(await clean.fingerprint()).toEqual(cleanRows);
});
