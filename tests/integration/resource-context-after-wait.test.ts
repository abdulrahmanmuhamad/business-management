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
const caller=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_DATABASE_URL??"");
const inspector=createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_MIGRATION_DATABASE_URL??"");
const kinds=["reserve","api","finish","acquire","renew","release"] as const;
const observed=<T>(promise:Promise<T>)=>promise.then(value=>({value,error:null}),error=>({value:null,error}));
async function blocked(pid:number,blocker:number) {
  for(let attempt=0;attempt<500;attempt++) {
    const row=(await inspector.query<{blockers:number[]}>("SELECT pg_blocking_pids($1) blockers",[pid])).rows[0];
    if(row?.blockers.includes(blocker))return;
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  throw new Error("Expected the ordinary resource command to reach its held lock.");
}
async function fixture() {
  const label=randomUUID(),email=`resource-context-${label}@example.test`;
  const home=await createPosMigrationTenant(runtime,`contextHome${label}`);
  const firstCustomer=await createPosMigrationTenant(runtime,`contextB${label}`),secondCustomer=await createPosMigrationTenant(runtime,`contextC${label}`);
  const person=await db.provisionIdentity(runtime,{email,name:"Synthetic shared accountant",emailVerified:true});
  await db.addTenantMembership(runtime,{tenantId:home.tenantId,actorUserId:home.owner.userId,subjectUserId:person,role:"employee",idempotencyKey:randomUUID()});
  const sid=randomUUID();
  await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`,[sid,person,randomUUID(),home.tenantId]);
  for(const target of [firstCustomer,secondCustomer]) {
    const invite=await db.inviteAccountant(runtime,{sessionId:target.owner.sessionId,email,expiresInHours:24,idempotencyKey:randomUUID(),
      scope:{legal_entities:[],locations:[target.locations[0]],areas:["sales"],show_pay_rates:false,ends_on:null}});
    expect(await db.redeemEnrollmentInvitation(runtime,sid,invite.secret,randomUUID())).toMatchObject({accountant:true,state:"redeemed"});
  }
  const current=await db.readAccountantMe(runtime,sid),location=current.legal_entities?.[0]?.locations[0]?.id;
  const first=location===firstCustomer.locations[0]?firstCustomer:secondCustomer,second=first===firstCustomer?secondCustomer:firstCustomer;
  expect(location).toBe(first.locations[0]);
  return {person,sid,first,second};
}
async function resourceFacts(tenants:readonly string[]) {
  return (await inspector.query(`SELECT
    (SELECT COALESCE(jsonb_agg(to_jsonb(u) ORDER BY u.tenant_id,u.resource,u.bucket_start),'[]') FROM bm.customer_budget_usage u WHERE u.tenant_id=ANY($1::uuid[])) usage,
    (SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.tenant_id,r.id),'[]') FROM bm.customer_budget_reservations r WHERE r.tenant_id=ANY($1::uuid[])) reservations,
    (SELECT COALESCE(jsonb_agg(to_jsonb(l) ORDER BY l.tenant_id,l.id),'[]') FROM bm.customer_export_leases l WHERE l.tenant_id=ANY($1::uuid[])) leases`,[tenants])).rows[0];
}
beforeAll(async()=>{await isolated.setup();caller.options.max=1;});
afterAll(async()=>{
  try {await Promise.all([endOwnedDatabasePool(runtime),endOwnedDatabasePool(caller),endOwnedDatabasePool(inspector)]);}
  finally {await isolated.close();}
});

describe("generic customer resource context after ordinary waits",()=>{
  for(const kind of kinds)for(const change of [false,true]) {
    it(`${kind} ${change?"refuses a changed canonical customer without changing its original receipt":"completes under the unchanged current customer"}`,async()=>{
      const f=await fixture(),tenants=[f.first.tenantId,f.second.tenantId],key=randomUUID();
      let reservation:Extract<db.CustomerBudgetReservation,{allowed:true}>|undefined;
      let lease:Extract<db.CustomerExportLease,{allowed:true}>|undefined;
      if(kind==="finish") {
        const initial=await db.reserveCustomerBudget(runtime,{sessionId:f.sid,scope:"accountant",resource:"exports",units:"1",idempotencyKey:key});
        if(!initial.allowed)throw new Error("Expected the original resource reservation.");reservation=initial;
      }
      if(kind==="renew"||kind==="release") {
        const initial=await db.acquireCustomerExportLease(runtime,{sessionId:f.sid,scope:"accountant",idempotencyKey:key});
        if(!initial.allowed)throw new Error("Expected the original resource lease.");lease=initial;
      }
      const before=await resourceFacts(tenants);
      const connection=await caller.connect(),pid=(await connection.query<{pid:number}>("SELECT pg_backend_pid() pid")).rows[0]?.pid;connection.release();
      const barrier=await inspector.connect(),barrierPid=(await barrier.query<{pid:number}>("SELECT pg_backend_pid() pid")).rows[0]?.pid;
      if(pid===undefined||barrierPid===undefined)throw new Error("Expected isolated actor backends.");
      let pending:ReturnType<typeof observed<unknown>>|undefined;
      try {
        await barrier.query("BEGIN");
        if(kind==="release")await barrier.query("SELECT id FROM bm.customer_export_leases WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[f.first.tenantId,lease?.lease_id]);
        else if(kind==="acquire"||kind==="renew")await barrier.query("SELECT pg_advisory_xact_lock(24702,1)");
        else await barrier.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text,24701))",[`${f.first.tenantId}:${kind==="api"?"api_requests":"exports"}`]);
        const operation=():Promise<unknown>=>{
          if(kind==="reserve")return db.reserveCustomerBudget(caller,{sessionId:f.sid,scope:"accountant",resource:"exports",units:"1",idempotencyKey:key});
          if(kind==="api")return db.consumeCustomerApiBudget(caller,{sessionId:f.sid,scope:"accountant"});
          if(kind==="acquire")return db.acquireCustomerExportLease(caller,{sessionId:f.sid,scope:"accountant",idempotencyKey:key});
          if(kind==="finish"&&reservation!==undefined)return db.finishCustomerBudget(caller,{sessionId:f.sid,scope:"accountant",reservationId:reservation.reservation_id,leaseToken:reservation.lease_token,outcome:"commit"});
          if(lease!==undefined) {
            const input={sessionId:f.sid,scope:"accountant" as const,leaseId:lease.lease_id,leaseToken:lease.lease_token};
            return kind==="renew"?db.renewCustomerExportLease(caller,input):db.releaseCustomerExportLease(caller,input);
          }
          throw new Error("Expected a fixed resource intent.");
        };
        pending=observed(operation());
        await blocked(pid,barrierPid);
        if(change) {
          await db.addTenantMembership(runtime,{tenantId:f.first.tenantId,actorUserId:f.first.owner.userId,subjectUserId:f.person,role:"employee",idempotencyKey:randomUUID()});
          expect((await db.readAccountantMe(runtime,f.sid)).legal_entities?.[0]?.locations[0]?.id).toBe(f.second.locations[0]);
        }
        await barrier.query("COMMIT");
        const result=await pending;
        if(change) {
          expect(result.error).toMatchObject({code:"BM404"});expect(result.value).toBeNull();
          expect(await resourceFacts(tenants)).toEqual(before);
        } else {
          expect(result.error).toBeNull();
          if(kind==="renew"||kind==="release")expect(result.value).toBe(true);
          else if(kind==="finish")expect(result.value).toMatchObject({state:"committed",reservation_id:reservation?.reservation_id});
          else expect(result.value).toMatchObject({allowed:true});
          if(kind==="reserve")reservation=result.value as typeof reservation;
          if(kind==="acquire")lease=result.value as typeof lease;
          expect((await inspector.query("SELECT count(*)::int n FROM bm.customer_budget_usage WHERE tenant_id=$1",[f.second.tenantId])).rows[0]?.n).toBe(0);
        }
      }finally{
        await barrier.query("ROLLBACK");barrier.release();await pending;
        // The newly approved membership can select its business explicitly to
        // release this person's own original hold. It gains no financial grant.
        if(change)await db.selectSessionBusiness(runtime,f.sid,f.first.tenantId);
        const scope=change?"business" as const:"accountant" as const;
        if(reservation!==undefined&&(change||kind!=="finish"))await db.finishCustomerBudget(runtime,{sessionId:f.sid,scope,reservationId:reservation.reservation_id,leaseToken:reservation.lease_token,outcome:"release"});
        if(lease!==undefined&&!(kind==="release"&&!change))expect(await db.releaseCustomerExportLease(runtime,{sessionId:f.sid,scope,leaseId:lease.lease_id,leaseToken:lease.lease_token})).toBe(true);
      }
    });
  }
});
