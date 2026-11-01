import{randomUUID}from'node:crypto';
import{afterAll,beforeAll,expect,it}from'vitest';
import * as db from'@bm/database';
import{withWorkerTransaction}from'../../packages/database/src/pool';
import{outageDatabase}from'../support/outage-database.mjs';
import{createOwnedDatabasePool,endOwnedDatabasePool}from'../support/owned-database-pool';
import{createPosMigrationTenant}from'../support/pos-migration-fixture';
const isolated=outageDatabase(process.env,db.createDatabasePool);
let runtime:db.DatabasePool,worker:db.DatabasePool,inspect:db.DatabasePool;
beforeAll(async()=>{await isolated.setup();runtime=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_DATABASE_URL??'');worker=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_WORKER_DATABASE_URL??'');inspect=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_MIGRATION_DATABASE_URL??'');});
afterAll(async()=>{await Promise.all([runtime,worker,inspect].filter(Boolean).map(endOwnedDatabasePool));await isolated.close();});

it('cancels server work within the existing client budget and discards the timed-out worker connection',async()=>{
 let pid=0;
 expect(worker.options.max).toBe(10);expect(worker.options.query_timeout).toBe(5000);expect(worker.options.connectionTimeoutMillis).toBe(2000);
 await expect(withWorkerTransaction(worker,async c=>{
  const state=(await c.query("SELECT pg_backend_pid() pid,current_setting('statement_timeout') timeout")).rows[0];
  pid=Number(state.pid);expect(state.timeout).toBe('4975ms');
  await c.query('SELECT pg_sleep(12)');
 })).rejects.toMatchObject({code:'57014'});
 await expect.poll(async()=>Number((await inspect.query('SELECT count(*) n FROM pg_stat_activity WHERE pid=$1',[pid])).rows[0].n)).toBe(0);
 expect(await db.databaseIsReady(worker)).toBe(true);
});

it('rolls back a cancelled command and lets the same idempotency key commit and replay exactly once',async()=>{
 const f=await createPosMigrationTenant(runtime,'Cancellation atomicity'),key=randomUUID(),occurredAt=new Date().toISOString();let provisional='';
 await expect(db.withApplicationTransaction(runtime,async c=>{
  const row=(await c.query("SELECT bm.create_safe_drop($1,NULL,$2,$3::timestamptz,0::smallint,NULL,'bounded cancellation',ARRAY[]::uuid[],'Reg Safe','USD','1',NULL,$4) result",[f.owner.sessionId,f.locations[0],occurredAt,key])).rows[0].result;
  provisional=String(row.id);await c.query('SELECT pg_sleep(12)');
 })).rejects.toMatchObject({code:'57014'});
 expect(Number((await inspect.query('SELECT count(*) n FROM bm.operation_records WHERE tenant_id=$1 AND id=$2',[f.tenantId,provisional])).rows[0].n)).toBe(0);
 const input={sessionId:f.owner.sessionId,locationId:f.locations[0],occurredAt,category:'Reg Safe' as const,pncMachineId:null,notes:'bounded cancellation',amount:{currency:'USD',minorUnits:'1'},idempotencyKey:key};
 const committed=await db.createSafeDrop(runtime,input),replay=await db.createSafeDrop(runtime,input);
 expect(replay).toEqual(committed);expect(committed.amount.minorUnits).toBe('1');
 expect(Number((await inspect.query('SELECT count(*) n FROM bm.operation_records WHERE tenant_id=$1',[f.tenantId])).rows[0].n)).toBe(1);
});
