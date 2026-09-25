import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, createDatabasePool, createTenantFoundation,
  discoverAdministrationOptions, discoverLocationOptions, provisionIdentity,
  provisionTenantPrimaryOwner, withTenantTransaction
  , mutateSalesCategory
} from "../../packages/database/src/index.js";

if(existsSync(".env"))process.loadEnvFile(".env");
const runtimeUrl=process.env.TEST_DATABASE_URL;
const migrationUrl=process.env.TEST_MIGRATION_DATABASE_URL;
if(!runtimeUrl || !migrationUrl)throw new Error("Discovery integration tests require test database URLs.");
const runtime=createDatabasePool(runtimeUrl),inspector=createDatabasePool(migrationUrl);
let tenantId:string,locationId:string,otherLocationId:string,ownerId:string,ownerSession:string,employeeSession:string;

async function session(userId:string,tenant:string) {
  const id=randomUUID();
  await inspector.query(`INSERT INTO bm_auth.sessions
    (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
  [id,userId,randomUUID().replaceAll("-","")+randomUUID().replaceAll("-",""),tenant]);
  return id;
}

beforeAll(async()=>{
  tenantId=randomUUID();locationId=randomUUID();otherLocationId=randomUUID();
  const legalEntityId=randomUUID();
  await createTenantFoundation(runtime,{tenantId,legalEntityId,locationId,tenantName:"Discovery tenant",
    legalEntityName:"Discovery entity",locationName:"Discovery location",locationType:"gas_station",timezone:"UTC",
    currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"00:00:00"});
  await inspector.query(`INSERT INTO bm.locations
    (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
    VALUES($1,$2,$3,'Other location','restaurant','UTC','USD',2,'22:00','00:00')`,[tenantId,otherLocationId,legalEntityId]);
  ownerId=await provisionIdentity(runtime,{email:`owner-${randomUUID()}@example.test`,name:"Owner Person",emailVerified:true});
  await provisionTenantPrimaryOwner(runtime,tenantId,ownerId); ownerSession=await session(ownerId,tenantId);
  const employeeId=await provisionIdentity(runtime,{email:`employee-${randomUUID()}@example.test`,name:"Employee Person",emailVerified:true});
  const membershipId=await addTenantMembership(runtime,{tenantId,actorUserId:ownerId,subjectUserId:employeeId,role:"employee",idempotencyKey:randomUUID()});
  await assignLocation(runtime,{tenantId,actorUserId:ownerId,membershipId,locationId,role:"employee",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
  employeeSession=await session(employeeId,tenantId);
  const machines=Array.from({length:3},(_,index)=>[tenantId,randomUUID(),locationId,`Machine ${index+1}`]);
  await withTenantTransaction(runtime,tenantId,async(client)=>{
    for(const values of machines)await client.query(`INSERT INTO bm.pnc_machines
      (tenant_id,id,location_id,label,active_from) VALUES($1,$2,$3,$4,statement_timestamp()-interval '1 day')`,values);
    await client.query(`INSERT INTO bm.pnc_machines
      (tenant_id,id,location_id,label,active_from,active_until) VALUES($1,$2,$3,'Expired machine',statement_timestamp()-interval '2 days',statement_timestamp()-interval '1 day')`,
    [tenantId,randomUUID(),locationId]);
    await client.query(`INSERT INTO bm.tenant_settings(tenant_id,key,value) VALUES
      ($1,'sales_categories',$2::jsonb),($1,'calculation_policies',$3::jsonb)`,[tenantId,
        JSON.stringify([{id:randomUUID(),label:"Fuel",active:true},{id:randomUUID(),label:"Hidden",active:false}]),
        JSON.stringify([{id:randomUUID(),label:"Standard hourly",active:true}])]);
  });
  await mutateSalesCategory(runtime,{sessionId:ownerSession,locationId,action:"create",label:"Fuel",idempotencyKey:randomUUID()});
});
afterAll(async()=>{await runtime.end();await inspector.end();});

describe("V1 selector discovery Foundation",()=>{
  it("returns bounded, labeled, location-scoped machine pages and configured options",async()=>{
    const first=await discoverLocationOptions(runtime,{sessionId:ownerSession,locationId,kind:"pnc_machine",limit:2});
    expect(first?.items).toHaveLength(2); expect(first?.nextKey).toMatch(/^[0-9a-f-]{36}$/u);
    const second=await discoverLocationOptions(runtime,{sessionId:ownerSession,locationId,kind:"pnc_machine",limit:2,afterId:first?.nextKey??undefined});
    expect(second?.items).toHaveLength(1); expect(second?.nextKey).toBeNull();
    expect([...(first?.items??[]),...(second?.items??[])].every(item=>Object.keys(item).every(key=>["id","label","version"].includes(key)))).toBe(true);
    expect((await discoverLocationOptions(runtime,{sessionId:ownerSession,locationId:otherLocationId,kind:"pnc_machine"}))?.items).toEqual([]);
    expect((await discoverLocationOptions(runtime,{sessionId:ownerSession,locationId,kind:"sales_category"}))?.items).toHaveLength(1);
    expect((await discoverLocationOptions(runtime,{sessionId:ownerSession,locationId,kind:"calculation_policy"}))?.items[0]).toMatchObject({label:"Standard hourly"});
  });

  it("projects meaningful people without email or payroll amounts and revalidates authority",async()=>{
    const people=await discoverLocationOptions(runtime,{sessionId:ownerSession,locationId,kind:"person",query:"employee"});
    expect(people?.items).toHaveLength(1);
    expect(people?.items[0]).toMatchObject({label:"Employee Person",role:"employee",location_role:"employee"});
    expect(people?.items[0]).not.toHaveProperty("email");
    const schedulePeople=await discoverLocationOptions(runtime,{sessionId:ownerSession,locationId,kind:"schedule_person"});
    expect(schedulePeople?.items[0]).not.toHaveProperty("payroll_state");
    expect(await discoverLocationOptions(runtime,{sessionId:employeeSession,locationId,kind:"person"})).toBeNull();
    await inspector.query("UPDATE bm_auth.sessions SET expires_at=statement_timestamp()-interval '1 second' WHERE id=$1",[ownerSession]);
    await expect(discoverLocationOptions(runtime,{sessionId:ownerSession,locationId,kind:"pnc_machine"})).rejects.toMatchObject({code:"BM403"});
    ownerSession=await session(ownerId,tenantId);
  });

  it("discovers only tenant administration records and exact-email invite targets",async()=>{
    const memberships=await discoverAdministrationOptions(runtime,{sessionId:ownerSession,kind:"membership",limit:1});
    expect(memberships?.items).toHaveLength(1); expect(memberships?.nextKey).not.toBeNull();
    expect(memberships?.items[0]).not.toHaveProperty("email");
    const candidateEmail=`candidate-${randomUUID()}@example.test`;
    const candidateId=await provisionIdentity(runtime,{email:candidateEmail,name:"Invite Candidate",emailVerified:true});
    expect((await discoverAdministrationOptions(runtime,{sessionId:ownerSession,kind:"invitable_user",query:candidateEmail}))?.items)
      .toEqual([{id:candidateId,label:"Invite Candidate",email:candidateEmail}]);
    expect((await discoverAdministrationOptions(runtime,{sessionId:ownerSession,kind:"invitable_user",query:"candidate"}))?.items).toEqual([]);
  });
});
