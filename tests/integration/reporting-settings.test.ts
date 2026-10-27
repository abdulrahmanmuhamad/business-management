import {writeTestEvidence} from '../support/test-evidence.js';
import {randomUUID,createHash} from 'node:crypto';
import {existsSync,readFileSync,readdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {afterAll,beforeAll,expect,it} from 'vitest';
import * as db from '@bm/database';
import {outageDatabase} from '../support/outage-database.mjs';
import {createPosMigrationTenant} from '../support/pos-migration-fixture.js';
import {createOwnedDatabasePool,endOwnedDatabasePool} from '../support/owned-database-pool.js';
import {migrationFixture} from '../support/settings-migration-fixture.js';
if(existsSync('.env'))process.loadEnvFile('.env');
const isolated=outageDatabase(process.env,db.createDatabasePool);
const runtime=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_DATABASE_URL??''),worker=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_WORKER_DATABASE_URL??''),inspect=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_MIGRATION_DATABASE_URL??'');
beforeAll(()=>isolated.setup());
afterAll(async()=>{try{await Promise.all([endOwnedDatabasePool(runtime),endOwnedDatabasePool(worker),endOwnedDatabasePool(inspect)]);}finally{await isolated.close();}});
const head='089_bm027_module_settings_freshness.sql';
const cmd=(loc:string,date='2026-01-01'):db.OperationalReportRequest=>({location_ids:[loc],period:'daily',from_date:date,through_date:date,format:'json'});
async function publish(pool:db.DatabasePool,wp:db.DatabasePool,sessionId:string,command:db.OperationalReportRequest){
 const receipt=await db.requestOperationalReport(pool,{sessionId,command,idempotencyKey:randomUUID()});
 const claim=await db.claimOperationalReport(wp);expect(claim.job_id).toBe(receipt.operation_id);expect(await db.settleOperationalReport(wp,claim)).toMatchObject({status:'succeeded'});
 const status=await db.readOperationalReport<{report_id:string}>(pool,{sessionId,kind:'status',id:receipt.operation_id});return status.report_id;
}
async function currentId(tenant:string,prior:string){return String((await inspect.query('SELECT s.latest_revision_id FROM bm.reporting_revisions r JOIN bm.reporting_series s ON s.tenant_id=r.tenant_id AND s.id=r.series_id WHERE r.tenant_id=$1 AND r.id=$2',[tenant,prior])).rows[0]?.latest_revision_id);}
async function regenerate(count=1){
 const scheduled=await Promise.all([db.withWorkerTransaction(worker,c=>c.query('SELECT bm.reporting_schedule() result')),db.withWorkerTransaction(worker,c=>c.query('SELECT bm.reporting_schedule() result'))]);
 expect(scheduled.map(x=>x.rows[0]?.result.status).sort()).toEqual(count===2?['enqueued','enqueued']:['enqueued','idle']);
 for(let n=0;n<count;n++){const claim=await db.claimOperationalReport(worker);expect(await db.settleOperationalReport(worker,claim)).toMatchObject({status:'succeeded'});expect(await db.settleOperationalReport(worker,claim)).toMatchObject({status:'succeeded'});}
 expect(await db.processOneOperationalReport(worker)).toEqual({status:'idle'});
}
it.each(['lottery','ebt'] as const)('%s transitions preserve history, exclude disabled amounts, isolate locations/tenants, coalesce jobs and suppress no-op/replay effects',async module=>{
 const f=await createPosMigrationTenant(runtime,'Synthetic R1 '+module),other=await createPosMigrationTenant(runtime,'Synthetic R1 unrelated');
 const sessionId=f.owner.sessionId,locationId=f.locations[0],base={sessionId,locationId};
 const configure=module==='lottery'?db.configureLottery:db.configureEbt;
 await configure(runtime,{...base,enabled:true,expectedVersion:0,idempotencyKey:randomUUID()});
 if(module==='lottery')for(const [field,units] of [['Actual','120'],['Registered','100']])await db.mutateLottery(runtime,{...base,action:'create',payload:{business_date:'2026-01-01',component:'Lottery Sales',field,amount:{currency:'USD',minor_units:units}},idempotencyKey:randomUUID()});
 const first=await publish(runtime,worker,sessionId,cmd(locationId)),anotherDate=await publish(runtime,worker,sessionId,cmd(locationId,'2026-02-01'));
 const unrelated=await publish(runtime,worker,sessionId,cmd(f.locations[1])),foreign=await publish(runtime,worker,other.owner.sessionId,cmd(other.locations[0]));
 const read=(id=first)=>db.readOperationalReport(runtime,{sessionId,kind:'report',id});
 const frozen=async()=> (await inspect.query('SELECT r.*, (SELECT jsonb_agg(to_jsonb(x) ORDER BY ordinal) FROM bm.reporting_rows x WHERE x.tenant_id=r.tenant_id AND x.report_id=r.id) rows,(SELECT jsonb_agg(to_jsonb(x) ORDER BY ordinal) FROM bm.reporting_inputs x WHERE x.tenant_id=r.tenant_id AND x.report_id=r.id) inputs FROM bm.reporting_revisions r WHERE tenant_id=$1 AND id=$2',[f.tenantId,first])).rows;
 const sources=async()=> (await inspect.query(`SELECT (SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM bm.lottery_contributions x WHERE tenant_id=$1) contributions,(SELECT jsonb_agg(to_jsonb(x) ORDER BY contribution_id,version) FROM bm.lottery_revisions x WHERE tenant_id=$1) revisions`,[f.tenantId])).rows;
 const before=await frozen(),sourceBefore=await sources();expect(await read()).toMatchObject({freshness:'current'});
 const effects=async()=> (await inspect.query("SELECT (SELECT count(*) FROM bm.reporting_dirty WHERE tenant_id=$1) dirty,(SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1) events,(SELECT count(*) FROM bm.durable_jobs WHERE tenant_id=$1) jobs,(SELECT count(*) FROM bm.notification_inbox WHERE tenant_id=$1) notices,(SELECT count(*) FROM bm.notification_dispatches WHERE tenant_id=$1) dispatches",[f.tenantId])).rows;
 const disable={...base,enabled:false,expectedVersion:1,idempotencyKey:randomUUID()};await configure(runtime,disable);
 expect(await read()).toMatchObject({freshness:'revision_pending'});expect(await read(anotherDate)).toMatchObject({freshness:'revision_pending'});
 expect(await read(unrelated)).toMatchObject({freshness:'current'});expect(await db.readOperationalReport(runtime,{sessionId:other.owner.sessionId,kind:'report',id:foreign})).toMatchObject({freshness:'current'});
 const afterDisable=await effects();await configure(runtime,disable);expect(await effects()).toEqual(afterDisable);
 await configure(runtime,{...base,enabled:false,expectedVersion:2,idempotencyKey:randomUUID()});expect(await effects()).toEqual(afterDisable);
 await expect(configure(runtime,{...base,enabled:true,expectedVersion:0,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM409'});expect(await effects()).toEqual(afterDisable);
 await expect(configure(runtime,{...base,sessionId:other.owner.sessionId,enabled:true,expectedVersion:3,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'BM404'});expect(await effects()).toEqual(afterDisable);
 // Two affected periods, each one dirty intent and one coalesced regeneration.
 expect((await inspect.query('SELECT series_id,count(*)::int n FROM bm.reporting_dirty WHERE tenant_id=$1 GROUP BY series_id',[f.tenantId])).rows.map(x=>x.n)).toEqual([1,1]);
 await regenerate(2);
 const second=await currentId(f.tenantId,first);expect(await read(second)).toMatchObject({version:2,freshness:'current',supersedes_id:first});expect(await read()).toMatchObject({freshness:'superseded'});
 const disabled=await db.readOperationalReport<{items:Record<string,unknown>[]}>(runtime,{sessionId,kind:'rows',id:second});
 if(module==='lottery'){expect(disabled.items[0]?.lottery).toBeNull();expect(await read(second)).toMatchObject({summary:[{modules:{lottery:{lottery_sales:{enabled_days:0,actual:null,registered:null,difference:null}}}}]});}
 else expect(disabled.items[0]?.ebt).toEqual({state:'disabled',subtotal:null,expected_shifts:null,missing_shifts:null});
 expect(await frozen()).toEqual(before);expect(await sources()).toEqual(sourceBefore);
 await configure(runtime,{...base,enabled:true,expectedVersion:3,idempotencyKey:randomUUID()});await regenerate(2);const third=await currentId(f.tenantId,first);expect(await read(third)).toMatchObject({version:3,freshness:'current'});
 if(module==='lottery')expect(await db.readOperationalReport(runtime,{sessionId,kind:'rows',id:third})).toMatchObject({items:[{lottery:{lottery_sales:{actual:{minor_units:'120'},registered:{minor_units:'100'},difference:{minor_units:'20'}}}}]});
 for(let n=0;n<500;n++){if((await db.processOneNotificationEvent(worker)).status==='idle')break;if(n===499)throw Error('Notification backlog did not converge');}
 const notices=(await inspect.query("SELECT target_id,recipient_id,count(*)::int n FROM bm.notification_inbox WHERE tenant_id=$1 AND kind='report_revision' GROUP BY 1,2",[f.tenantId])).rows;expect(notices.length).toBeGreaterThan(0);expect(notices.every(x=>x.n===1)).toBe(true);
 const dispatches=(await inspect.query("SELECT d.notification_id,d.channel,d.subscription_id,count(*)::int n FROM bm.notification_dispatches d JOIN bm.notification_inbox i ON i.tenant_id=d.tenant_id AND i.id=d.notification_id WHERE i.tenant_id=$1 AND i.kind='report_revision' GROUP BY 1,2,3",[f.tenantId])).rows;expect(dispatches.length).toBeGreaterThan(0);expect(dispatches.every(x=>x.n===1)).toBe(true);
 const publications=(await inspect.query("SELECT aggregate_id,count(*)::int n FROM bm.outbox_events WHERE tenant_id=$1 AND event_type='report.revision.published.v1' GROUP BY 1",[f.tenantId])).rows;expect(publications).toHaveLength(7);expect(publications.every(x=>x.n===1)).toBe(true);
 writeTestEvidence(`${module}-history.json`,{first,second,third,before,after:await frozen(),publications,notices,dispatches});
});
it('keeps a settings commit after the publication snapshot pending, then converges without duplicate effects',async()=>{
 const f=await createPosMigrationTenant(runtime,'Synthetic concurrent R1'),sessionId=f.owner.sessionId,locationId=f.locations[0],base={sessionId,locationId};
 await db.configureLottery(runtime,{...base,enabled:true,expectedVersion:0,idempotencyKey:randomUUID()});
 const receipt=await db.requestOperationalReport(runtime,{sessionId,command:cmd(locationId),idempotencyKey:randomUUID()}),claim=await db.claimOperationalReport(worker);expect(claim.job_id).toBe(receipt.operation_id);
 const gate=await inspect.connect(),key=827089;await gate.query('BEGIN');await gate.query('SELECT pg_advisory_xact_lock($1)',[key]);
 await inspect.query(`CREATE FUNCTION bm.r1_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(${key}); RETURN NEW; END $$; CREATE TRIGGER r1_pause BEFORE INSERT ON bm.reporting_rows FOR EACH ROW EXECUTE FUNCTION bm.r1_pause()`);
 const pending=db.settleOperationalReport(worker,claim);
 try{
  let blocked=false;for(let n=0;n<100;n++){blocked=(await inspect.query("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=$1 AND NOT granted) present",[key])).rows[0]?.present===true;if(blocked)break;await new Promise(r=>setTimeout(r,10));}expect(blocked).toBe(true);
  await db.configureLottery(runtime,{...base,enabled:false,expectedVersion:1,idempotencyKey:randomUUID()});await gate.query('ROLLBACK');expect(await pending).toMatchObject({status:'succeeded'});
 }finally{await gate.query('ROLLBACK');gate.release();await inspect.query('DROP TRIGGER r1_pause ON bm.reporting_rows; DROP FUNCTION bm.r1_pause()');}
 const status=await db.readOperationalReport<{report_id:string}>(runtime,{sessionId,kind:'status',id:receipt.operation_id});expect(await db.readOperationalReport(runtime,{sessionId,kind:'report',id:status.report_id})).toMatchObject({freshness:'revision_pending'});
 expect(await db.readOperationalReport(runtime,{sessionId,kind:'rows',id:status.report_id})).toMatchObject({items:[{lottery:{lottery_sales:{actual:null}}}]});await regenerate();
 const id=await currentId(f.tenantId,status.report_id);expect(await db.readOperationalReport(runtime,{sessionId,kind:'report',id})).toMatchObject({version:2,freshness:'current'});expect(await db.readOperationalReport(runtime,{sessionId,kind:'rows',id})).toMatchObject({items:[{lottery:null}]});
 const results=await Promise.allSettled([db.configureLottery(runtime,{...base,enabled:true,expectedVersion:2,idempotencyKey:randomUUID()}),db.configureLottery(runtime,{...base,enabled:true,expectedVersion:2,idempotencyKey:randomUUID()})]);expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1);expect(results.filter(x=>x.status==='rejected').map(x=>x.reason.code)).toEqual(['BM409']);await regenerate();
});
it('preserves every protected 001–088 migration byte against the required starting commit',()=>{
 const files=readdirSync('packages/database/migrations').filter(x=>x<head).sort(),hashes:Record<string,string>={};
 const blobs=execFileSync('git',['cat-file','--batch'],{input:files.map(file=>`372a6ae733bbbd67af11855a31940c40e1a09cc6:packages/database/migrations/${file}`).join('\n')+'\n',maxBuffer:20_000_000});
 let offset=0;for(const file of files){
  const end=blobs.indexOf(10,offset),header=/^[0-9a-f]+ blob (\d+)$/u.exec(blobs.subarray(offset,end).toString('ascii'));if(!header?.[1])throw Error('Missing protected migration blob: '+file);
  const size=Number(header[1]);offset=end+1;const bytes=readFileSync('packages/database/migrations/'+file);expect(bytes).toEqual(blobs.subarray(offset,offset+size));offset+=size+1;hashes[file]=createHash('sha256').update(bytes).digest('hex');
 }
 hashes[head]=createHash('sha256').update(readFileSync('packages/database/migrations/'+head)).digest('hex');writeTestEvidence("migration-hashes.json",hashes);
});
it('upgrades mismatched published snapshots atomically, replays cleanly and rolls back injected failure',async()=>{
 const f=await migrationFixture(head);expect(f.run().status).toBe(0);const tenant=await createPosMigrationTenant(f.runtime,'Synthetic R1 upgrade'),sessionId=tenant.owner.sessionId,locationId=tenant.locations[0];
 const url=new URL(process.env.TEST_WORKER_DATABASE_URL??'');url.pathname=new URL(String(f.owner.options.connectionString)).pathname;const wp=createOwnedDatabasePool(url.toString());
 try{
  await db.configureLottery(f.runtime,{sessionId,locationId,enabled:true,expectedVersion:0,idempotencyKey:randomUUID()});const id=await publish(f.runtime,wp,sessionId,cmd(locationId));await db.configureLottery(f.runtime,{sessionId,locationId,enabled:false,expectedVersion:1,idempotencyKey:randomUUID()});
  expect(await db.readOperationalReport(f.runtime,{sessionId,kind:'report',id})).toMatchObject({freshness:'current'});
  const aclSql="SELECT oid,proowner,proacl,proconfig FROM pg_proc WHERE oid IN ('bm.reporting_invalidate()'::regprocedure,'bm.lottery_configuration(uuid,uuid,uuid,boolean,integer,text)'::regprocedure,'bm.ebt_configuration(uuid,uuid,uuid,boolean,integer,text)'::regprocedure) ORDER BY oid",acl=(await f.owner.query(aclSql)).rows;
  const before=await f.fingerprint();f.add(true);const fault=f.run();expect(fault.status).not.toBe(0);expect(fault.stderr).toContain('division by zero');expect(await f.fingerprint()).toEqual(before);expect((await f.owner.query(aclSql)).rows).toEqual(acl);
  f.add();expect(f.run().status).toBe(0);expect(await db.readOperationalReport(f.runtime,{sessionId,kind:'report',id})).toMatchObject({freshness:'revision_pending'});
  const after=await f.fingerprint();for(const [table,rows] of Object.entries(before))if(!['"bm_migrations"."applied"','"bm"."outbox_events"','"bm"."reporting_dirty"'].includes(table))expect(after[table]).toEqual(rows);
  expect(f.run().status).toBe(0);expect(await f.fingerprint()).toEqual(after);expect((await f.owner.query(aclSql)).rows).toEqual(acl);
  expect(await db.processOneOperationalReport(wp)).toMatchObject({status:'succeeded'});
 }finally{await endOwnedDatabasePool(wp);}
});
it('applies and replays 089 on a clean database',async()=>{
 const clean=await migrationFixture(head);clean.add();expect(clean.run().status).toBe(0);const state=await clean.fingerprint();expect(clean.run().status).toBe(0);expect(await clean.fingerprint()).toEqual(state);
});
