import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as db from "@bm/database";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";
import { outageDatabase } from "../support/outage-database.mjs";
import { createOwnedDatabasePool, endOwnedDatabasePool } from "../support/owned-database-pool.js";

if(existsSync(".env"))process.loadEnvFile(".env");
const isolated=outageDatabase(process.env,db.createDatabasePool);
const runtime=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_DATABASE_URL??"");
const inspector=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_MIGRATION_DATABASE_URL??"");
const worker=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_WORKER_DATABASE_URL??"");
let target:Awaited<ReturnType<typeof createPosMigrationTenant>>,partner:string;
const observe=<T>(promise:Promise<T>)=>promise.then(value=>({value,error:null}),error=>({value:null,error}));
async function blocked(pid:number,blocker:number) {
  for(let attempt=0;attempt<500;attempt++) {
    const row=(await inspector.query<{blockers:number[]}>("SELECT pg_blocking_pids($1) blockers",[pid])).rows[0];
    if(row?.blockers.includes(blocker))return;
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  throw new Error("Expected the ordinary command to reach its fixture lock boundary.");
}
async function event() {
  const id=randomUUID();
  await inspector.query(`INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,payload)
    VALUES($1,$2,$3,'candidate',$4,1,'candidate.attention.v1',1,jsonb_build_object('id',$5::text,'kind','user'),'{}')`,
  [target.tenantId,id,target.locations[0],randomUUID(),target.owner.userId]);
  return id;
}
beforeAll(async()=>{
  await isolated.setup();
  target=await createPosMigrationTenant(runtime,"Synthetic notification location lock");
  const user=await db.provisionIdentity(runtime,{email:`notice-partner-${randomUUID()}@example.test`,name:"Synthetic notice partner",emailVerified:true});
  partner=await db.addTenantMembership(runtime,{tenantId:target.tenantId,actorUserId:target.owner.userId,subjectUserId:user,role:"partner",idempotencyKey:randomUUID()});
  await db.delegatePermission(runtime,{tenantId:target.tenantId,actorUserId:target.owner.userId,subjectMembershipId:partner,
    grant:{locationId:target.locations[0],feature:"operations",actions:["view"],fields:["operations.*"],canDelegate:false},idempotencyKey:randomUUID()});
  runtime.options.max=1;worker.options.max=1;
});
afterAll(async()=>{
  try {await Promise.all([endOwnedDatabasePool(runtime),endOwnedDatabasePool(inspector),endOwnedDatabasePool(worker)]);}
  finally {await isolated.close();}
});

describe("notification and financial location lock order",()=>{
  it("completes an ordinary first PNC Safe Drop while a notification worker waits before its inbox locks",async()=>{
    const location=target.locations[0],source=await event();
    expect((await inspector.query("SELECT count(*)::int n FROM bm.pnc_machines WHERE tenant_id=$1 AND location_id=$2",[target.tenantId,location])).rows[0]?.n).toBe(0);
    const app=await runtime.connect(),appPid=(await app.query<{pid:number}>("SELECT pg_backend_pid() pid")).rows[0]?.pid;app.release();
    const background=await worker.connect(),workerPid=(await background.query<{pid:number}>("SELECT pg_backend_pid() pid")).rows[0]?.pid;background.release();
    const barrier=await inspector.connect(),barrierPid=(await barrier.query<{pid:number}>("SELECT pg_backend_pid() pid")).rows[0]?.pid;
    if(appPid===undefined||workerPid===undefined||barrierPid===undefined)throw new Error("Expected isolated service backends.");
    const barrierKey=25501;
    let saving:ReturnType<typeof observe<Awaited<ReturnType<typeof db.createSafeDrop>>>>|undefined;
    let processing:ReturnType<typeof observe<Awaited<ReturnType<typeof db.processOneNotificationEvent>>>>|undefined;
    try {
      // Pause the normal PNC provision immediately after it has locked its
      // location. No application/worker body, role or recipient rule changes.
      await inspector.query(`CREATE FUNCTION bm.test_pnc_location_pause() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog
        AS $$ BEGIN PERFORM pg_advisory_xact_lock(${barrierKey});RETURN NEW;END $$;
        CREATE TRIGGER test_pnc_location_pause AFTER INSERT ON bm.pnc_machines FOR EACH ROW EXECUTE FUNCTION bm.test_pnc_location_pause()`);
      await barrier.query("BEGIN");await barrier.query("SELECT pg_advisory_xact_lock($1)",[barrierKey]);
      const key=randomUUID();
      saving=observe(db.createSafeDrop(runtime,{sessionId:target.owner.sessionId,locationId:location,occurredAt:new Date().toISOString(),
        category:"PNC Safe",pncMachineId:null,amount:{currency:"USD",minorUnits:"40000"},idempotencyKey:key}));
      await blocked(appPid,barrierPid);
      processing=observe(db.processOneNotificationEvent(worker));
      await blocked(workerPid,appPid);
      expect((await inspector.query("SELECT count(*)::int n FROM pg_locks WHERE pid=$1 AND locktype='advisory'",[workerPid])).rows[0]?.n).toBe(0);
      await barrier.query("COMMIT");
      const [saved,processed]=await Promise.all([saving,processing]);
      expect(saved.error).toBeNull();expect(processed.error).toBeNull();expect(processed.value).toEqual({status:"processed"});
      if(saved.value===null)throw new Error("Expected the acknowledged financial command.");
      expect((await inspector.query("SELECT amount_minor_units::text amount FROM bm.safe_drop_revisions WHERE tenant_id=$1 AND operation_record_id=$2",[target.tenantId,saved.value.id])).rows).toEqual([{amount:"40000"}]);
      expect((await inspector.query("SELECT count(*)::int n FROM bm.pnc_machines WHERE tenant_id=$1 AND location_id=$2",[target.tenantId,location])).rows[0]?.n).toBe(1);
      expect((await inspector.query("SELECT recipient_id FROM bm.notification_inbox WHERE tenant_id=$1 AND source_key LIKE 'cash-over:%'",[target.tenantId])).rows).toEqual([{recipient_id:partner}]);
      expect((await inspector.query("SELECT count(*)::int n FROM bm.consumer_effects WHERE tenant_id=$1 AND event_id=$2 AND consumer='notifications-v1'",[target.tenantId,source])).rows[0]?.n).toBe(1);
      expect((await inspector.query("SELECT status,attempt_count FROM bm.outbox_deliveries WHERE tenant_id=$1 AND event_id=$2 AND consumer='notifications-v1'",[target.tenantId,source])).rows[0]).toEqual({status:"processed",attempt_count:1});
    } finally {
      await barrier.query("ROLLBACK");barrier.release();
      await Promise.all([saving,processing]);
      await inspector.query("DROP TRIGGER IF EXISTS test_pnc_location_pause ON bm.pnc_machines;DROP FUNCTION IF EXISTS bm.test_pnc_location_pause()");
    }
  });
  it("retains one inbox effect and ordered recipient sequences under concurrent normal workers",async()=>{
    worker.options.max=6;
    const source=await event();
    const results=await Promise.all(Array.from({length:6},()=>db.processOneNotificationEvent(worker)));
    expect(results.every(result=>result.status==="processed"||result.status==="idle")).toBe(true);
    const rows=(await inspector.query("SELECT recipient_id,count(*)::int n FROM bm.notification_inbox WHERE tenant_id=$1 AND event_id=$2 GROUP BY recipient_id",[target.tenantId,source])).rows;
    expect(rows).toHaveLength(2);expect(rows.every(row=>row.n===1)).toBe(true);
    const sequences=(await inspector.query("SELECT recipient_id,count(*)::int n,count(DISTINCT sequence)::int distinct_n FROM bm.notification_inbox WHERE tenant_id=$1 GROUP BY recipient_id",[target.tenantId])).rows;
    expect(sequences.every(row=>row.n===row.distinct_n)).toBe(true);
    for(const signature of ["bm.notification_fanout(uuid,uuid,text,uuid,text,text,uuid,jsonb)","bm.notification_fanout_except(uuid,uuid,text,uuid,text,text,uuid,jsonb,uuid)"]) {
      expect((await inspector.query(`SELECT pg_get_userbyid(proowner) owner,prosecdef,proconfig,
        has_function_privilege('bm_app',oid,'EXECUTE') app,has_function_privilege('bm_worker',oid,'EXECUTE') worker,
        EXISTS(SELECT 1 FROM aclexplode(proacl) acl WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE') public
        FROM pg_proc WHERE oid=$1::regprocedure`,[signature])).rows[0]).toEqual({owner:"bm_queue_executor",prosecdef:true,proconfig:["search_path=pg_catalog"],app:false,worker:false,public:false});
    }
  });
});
