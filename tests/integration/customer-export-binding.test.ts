import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as db from "../../packages/database/src/index.js";
import { withCustomerExportBudget } from "../../apps/web/lib/customer-export-budget";
if (existsSync(".env")) process.loadEnvFile(".env");
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (!runtimeUrl || !migrationUrl) throw new Error("Export binding tests require isolated roles.");
const runtime = db.createDatabasePool(runtimeUrl), inspector = db.createDatabasePool(migrationUrl);
async function identity() {
  const email = `export-binding-${randomUUID()}@example.test`;
  return { email, id: await db.provisionIdentity(runtime,{email,name:"Synthetic export owner",emailVerified:true}) };
}
async function session(userId:string, tenantId:string) {
  const sid = randomUUID();
  await inspector.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`,[sid,userId,randomUUID(),tenantId]);
  return sid;
}
async function customer(ownerId:string) {
  const tenantId=randomUUID(),locationId=randomUUID();
  await db.createTenantFoundation(runtime,{tenantId,locationId,legalEntityId:randomUUID(),tenantName:`Synthetic export ${tenantId}`,
    legalEntityName:"Synthetic LLC",locationName:"Synthetic station",locationType:"gas_station",timezone:"UTC",currency:"USD",currencyPrecision:2,
    businessDayCutoff:"00:00:00",pncWindowCutoff:"22:00:00"});
  await db.provisionTenantPrimaryOwner(runtime,tenantId,ownerId);
  return {tenantId,locationId,sessionId:await session(ownerId,tenantId)};
}
const used = async (sid:string) => (await db.readCustomerUsage(runtime,sid)).items.find(x=>x.resource==="exports")?.used_units;
async function release(sid:string, lease:db.CustomerExportAdmission, scope?:"accountant") {
  if (!lease.allowed) throw new Error("Expected an accepted export");
  expect(await db.releaseCustomerExportLease(runtime,{sessionId:sid,leaseId:lease.lease_id,leaseToken:lease.lease_token,...(scope?{scope}:{})})).toBe(true);
}
afterAll(async()=>{await runtime.end();await inspector.end();});
describe("export admission remains bound to the intended customer",()=>{
  it("rolls back the slot and refuses preparation if normal business selection changed after the initial check",async()=>{
    const person=await identity(),a=await customer(person.id),b=await customer(person.id);
    const prepare=vi.fn(async()=>new Response("must not render"));
    const response=await withCustomerExportBudget(runtime,{sessionId:a.sessionId,actorId:person.id,expectedTenantId:a.tenantId,
      revalidate:async()=>{await db.selectSessionBusiness(runtime,a.sessionId,b.tenantId);return true;}},new AbortController().signal,prepare);
    expect(response.status).toBe(404);expect(prepare).not.toHaveBeenCalled();
    expect(await used(b.sessionId)).toBe("0");expect(await used(await session(person.id,a.tenantId))).toBe("0");
    expect((await inspector.query("SELECT count(*)::int n FROM bm.customer_export_leases WHERE tenant_id=ANY($1::uuid[])",[[a.tenantId,b.tenantId]])).rows[0]?.n).toBe(0);
  });
  it("commits A's slot and charge together before a later normal switch to B",async()=>{
    const person=await identity(),a=await customer(person.id),b=await customer(person.id);
    const lease=await db.admitCustomerExport(runtime,{sessionId:a.sessionId,expectedTenantId:a.tenantId,idempotencyKey:randomUUID()});
    expect(lease).toMatchObject({allowed:true,tenant_id:a.tenantId});
    await db.selectSessionBusiness(runtime,a.sessionId,b.tenantId);
    const original=await session(person.id,a.tenantId);
    expect(await used(original)).toBe("1");expect(await used(b.sessionId)).toBe("0");await release(original,lease);
  });
  it("keeps a concurrent business switch behind the canonical admission transaction until A is charged",async()=>{
    const person=await identity(),a=await customer(person.id),b=await customer(person.id),holder=await inspector.connect();
    let pending:Promise<db.CustomerExportAdmission>|undefined,switched:Promise<void>|undefined;
    let admissionPid=0;
    await holder.query("SELECT pg_advisory_lock(24702,1)");
    try {
      pending=db.admitCustomerExport(runtime,{sessionId:a.sessionId,expectedTenantId:a.tenantId,idempotencyKey:randomUUID()});
      // pg_locks is visible to the isolated migration role; pg_stat_activity
      // deliberately hides another role's query text, so do not depend on it.
      await vi.waitFor(async()=>{
        const rows=await inspector.query<{pid:number}>("SELECT pid FROM pg_locks WHERE locktype='advisory' AND classid=24702 AND objid=1 AND NOT granted");
        expect(rows.rows).toHaveLength(1);const row=rows.rows[0];if(!row)throw new Error("Admission must be waiting on the test lock");admissionPid=row.pid;
      });
      switched=db.selectSessionBusiness(runtime,a.sessionId,b.tenantId);
      await vi.waitFor(async()=>expect((await inspector.query(`SELECT count(*)::int n FROM pg_locks
        WHERE NOT granted AND $1=ANY(pg_blocking_pids(pid))`,[admissionPid])).rows[0]?.n).toBe(1));
    } finally {await holder.query("SELECT pg_advisory_unlock(24702,1)");holder.release();}
    if(!pending||!switched)throw new Error("The concurrent commands were not started");
    const lease=await pending;await switched;
    const original=await session(person.id,a.tenantId);
    expect(lease).toMatchObject({allowed:true,tenant_id:a.tenantId});expect(await used(original)).toBe("1");expect(await used(b.sessionId)).toBe("0");await release(original,lease);
  });
  it("binds canonical accountant B while the same person's selected owner business changes A to C",async()=>{
    const person=await identity(),other=await identity(),a=await customer(person.id),b=await customer(other.id),c=await customer(person.id);
    const invitation=await db.inviteAccountant(runtime,{sessionId:b.sessionId,email:person.email,expiresInHours:24,idempotencyKey:randomUUID(),
      scope:{legal_entities:[],locations:[b.locationId],areas:["sales"],show_pay_rates:false,ends_on:null}});
    expect(await db.redeemEnrollmentInvitation(runtime,a.sessionId,invitation.secret,randomUUID())).toMatchObject({accountant:true,state:"redeemed"});
    const me=await db.readAccountantMe(runtime,a.sessionId);if(!me.access_id)throw new Error("Expected canonical accountant access");
    await db.selectSessionBusiness(runtime,a.sessionId,c.tenantId);
    await expect(db.admitCustomerExport(runtime,{sessionId:a.sessionId,scope:"accountant",expectedAccountantAccessId:randomUUID(),idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"BM404"});
    expect(await used(b.sessionId)).toBe("0");
    const lease=await db.admitCustomerExport(runtime,{sessionId:a.sessionId,scope:"accountant",expectedAccountantAccessId:me.access_id,idempotencyKey:randomUUID()});
    expect(lease).toMatchObject({allowed:true,tenant_id:b.tenantId});expect(await used(b.sessionId)).toBe("1");
    expect(await used(c.sessionId)).toBe("0");expect(await used(await session(person.id,a.tenantId))).toBe("0");await release(a.sessionId,lease,"accountant");
  });
  it("rolls back both customers when an ordinary membership addition retargets canonical accountant access during admission",async()=>{
    const person=await identity(),owner=await identity(),a=await customer(person.id),b=await customer(owner.id),c=await customer(owner.id);
    for (const target of [b,c]) {
      const invitation=await db.inviteAccountant(runtime,{sessionId:target.sessionId,email:person.email,expiresInHours:24,idempotencyKey:randomUUID(),
        scope:{legal_entities:[],locations:[target.locationId],areas:["sales"],show_pay_rates:false,ends_on:null}});
      await db.redeemEnrollmentInvitation(runtime,a.sessionId,invitation.secret,randomUUID());
    }
    const original=await db.readAccountantMe(runtime,a.sessionId);if(!original.access_id)throw new Error("Expected original accountant access");
    const scopeId=original.legal_entities?.[0]?.locations[0]?.id;
    const first=scopeId===b.locationId?b:c,second=first===b?c:b;
    expect(scopeId).toBe(first.locationId);
    let added=false;
    // Pause only the adapter's ordinary SQL boundary. All operations still run
    // as real isolated roles and the second owner uses the canonical command.
    const observedPool=new Proxy(runtime,{get(target,property){
      if(property!=="connect")return Reflect.get(target,property,target);
      return async()=>{
        const client=await target.connect();
        return new Proxy(client,{get(connection,key){
          if(key==="query")return async(sql:string,values?:unknown[])=>{
            if(!added&&sql.startsWith("SELECT bm.customer_budget_reserve(")) {
              await db.addTenantMembership(runtime,{tenantId:first.tenantId,actorUserId:owner.id,subjectUserId:person.id,role:"employee",idempotencyKey:randomUUID()});
              added=true;
            }
            return connection.query(sql,values);
          };
          const value=Reflect.get(connection,key,connection);
          return typeof value==="function"?value.bind(connection):value;
        }});
      };
    }});
    await expect(db.admitCustomerExport(observedPool,{sessionId:a.sessionId,scope:"accountant",expectedAccountantAccessId:original.access_id,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"BM404"});
    expect(added).toBe(true);
    expect((await db.readAccountantMe(runtime,a.sessionId)).legal_entities?.[0]?.locations[0]?.id).toBe(second.locationId);
    expect(await used(first.sessionId)).toBe("0");expect(await used(second.sessionId)).toBe("0");
    expect((await inspector.query("SELECT count(*)::int n FROM bm.customer_export_leases WHERE tenant_id=ANY($1::uuid[])",[[first.tenantId,second.tenantId]])).rows[0]?.n).toBe(0);
    expect((await inspector.query("SELECT count(*)::int n FROM bm.customer_budget_reservations WHERE tenant_id=ANY($1::uuid[])",[[first.tenantId,second.tenantId]])).rows[0]?.n).toBe(0);
  });

});
