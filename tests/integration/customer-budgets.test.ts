import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { withCustomerExportBudget } from "../../apps/web/lib/customer-export-budget";
import { withExportBudget } from "../../apps/web/lib/export-budget";
import {
  acquireCustomerExportLease,configureCustomerBudget,consumeCustomerApiBudget,consumeCustomerBudget,createDatabasePool,createTenantFoundation,
  finishCustomerBudget,provisionIdentity,provisionTenantPrimaryOwner,readCustomerUsage,releaseCustomerExportLease,
  renewCustomerExportLease,reserveCustomerBudget,selectSessionBusiness,type CustomerBudgetResource
} from "../../packages/database/src/index.js";

if(existsSync(".env"))process.loadEnvFile(".env");
const runtimeUrl=process.env.TEST_DATABASE_URL,migrationUrl=process.env.TEST_MIGRATION_DATABASE_URL;
if(!runtimeUrl||!migrationUrl)throw new Error("Customer budget tests need isolated test database URLs.");
const runtime=createDatabasePool(runtimeUrl),inspector=createDatabasePool(migrationUrl);
let operatorId:string,operatorSession:string,sharedId:string;
async function session(user:string,tenant?:string){const id=randomUUID();await inspector.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
 VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`,[id,user,randomUUID().replaceAll("-","")+randomUUID().replaceAll("-",""),tenant??null]);return id;}
async function customer(ownerId=sharedId){const tenantId=randomUUID(),locationId=randomUUID();await createTenantFoundation(runtime,{tenantId,locationId,legalEntityId:randomUUID(),tenantName:`Budget tenant ${tenantId}`,
 legalEntityName:"Synthetic budget LLC",locationName:"Synthetic store",locationType:"restaurant",timezone:"UTC",currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"00:00:00"});
 await provisionTenantPrimaryOwner(runtime,tenantId,ownerId);return{tenantId,locationId,sessionId:await session(ownerId,tenantId)};}
async function policy(t:string,kind:CustomerBudgetResource,units:string|null,version=0,windowSeconds:number|null=kind==="storage_bytes"?null:86400){return configureCustomerBudget(runtime,{sessionId:operatorSession,tenantId:t,resource:kind,limitUnits:units,
 windowSeconds,expectedVersion:version,idempotencyKey:randomUUID(),reason:"Synthetic quota policy, not commercial pricing"});}
beforeAll(async()=>{operatorId=await provisionIdentity(runtime,{email:`quota-operator-${randomUUID()}@example.test`,name:"Quota operator",emailVerified:true});
 await inspector.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)",[operatorId]);operatorSession=await session(operatorId);
 sharedId=await provisionIdentity(runtime,{email:`quota-shared-${randomUUID()}@example.test`,name:"Shared quota user",emailVerified:true});});
afterAll(async()=>{await runtime.end();await inspector.end();});

describe("SV-05 shared customer budgets",()=>{
 it("composes shared admission and local rendering for the same person in two unrelated customers",async()=>{
  const a=await customer(),b=await customer();let entered=()=>{},release=()=>{};
  const started=new Promise<void>(resolve=>{entered=resolve;}),hold=new Promise<void>(resolve=>{release=resolve;});
  const keys:string[]=[];
  const pending=withCustomerExportBudget(runtime,{actorId:sharedId,sessionId:a.sessionId,expectedTenantId:a.tenantId,revalidate:async()=>true},new AbortController().signal,
   (signal,key)=>withExportBudget(key,signal,async()=>{keys.push(key);entered();await hold;return new Response("A");}));
  await started;
  try{
   const second=await withCustomerExportBudget(runtime,{actorId:sharedId,sessionId:b.sessionId,expectedTenantId:b.tenantId,revalidate:async()=>true},new AbortController().signal,
    (signal,key)=>withExportBudget(key,signal,async()=>{keys.push(key);return new Response("B");}));
   expect(second.status).toBe(200);expect(await second.text()).toBe("B");
   expect(keys).toEqual([`${a.tenantId}:${sharedId}`,`${b.tenantId}:${sharedId}`]);
  }finally{release();await(await pending).text();}
 });
 it("holds shared export slots through response completion while another customer's normal reads proceed",async()=>{
  const a=await customer(),b=await customer();await policy(a.tenantId,"exports","2");
  const source=(text:string)=>new Response(text,{headers:{"content-type":"text/plain"}});
  const first=await withCustomerExportBudget(runtime,{actorId:sharedId,revalidate:async()=>true,expectedTenantId:a.tenantId,sessionId:a.sessionId},new AbortController().signal,async()=>source("A original private package"));
  expect(first.status).toBe(200);
  expect((await withCustomerExportBudget(runtime,{actorId:sharedId,revalidate:async()=>true,expectedTenantId:a.tenantId,sessionId:a.sessionId},new AbortController().signal,async()=>source("must not prepare"))).status).toBe(429);
  // Shared identity and reused pool do not leak A's customer into B's counters.
  expect(await consumeCustomerApiBudget(runtime,{sessionId:b.sessionId,locationId:b.locationId})).toMatchObject({allowed:true});
  const second=await withCustomerExportBudget(runtime,{actorId:sharedId,revalidate:async()=>true,expectedTenantId:b.tenantId,sessionId:b.sessionId},new AbortController().signal,async()=>source("B package"));
  expect(second.status).toBe(200);expect(await first.text()).toBe("A original private package");
  expect(await second.text()).toBe("B package");
  expect((await readCustomerUsage(runtime,a.sessionId)).items.find(x=>x.resource==="exports")).toMatchObject({used_units:"1",reserved_units:"0"});
  expect((await readCustomerUsage(runtime,b.sessionId)).items.find(x=>x.resource==="api_requests")).toMatchObject({used_units:"1"});
  const retry=await withCustomerExportBudget(runtime,{actorId:sharedId,revalidate:async()=>true,expectedTenantId:a.tenantId,sessionId:a.sessionId},new AbortController().signal,async()=>source("second A"));
  await retry.body?.cancel();
  const refused=await withCustomerExportBudget(runtime,{actorId:sharedId,revalidate:async()=>true,expectedTenantId:a.tenantId,sessionId:a.sessionId},new AbortController().signal,async()=>source("quota bypass"));
  expect(refused.status).toBe(429);expect(await refused.text()).toContain("download allowance");
  const admitted=await acquireCustomerExportLease(runtime,{sessionId:a.sessionId,idempotencyKey:randomUUID()});
  expect(admitted.allowed).toBe(true);if(admitted.allowed)await releaseCustomerExportLease(runtime,{sessionId:a.sessionId,leaseId:admitted.lease_id,leaseToken:admitted.lease_token});
 });
 it("refuses publishing after session revocation during preparation while the other customer stays usable",async()=>{
  const a=await customer(),b=await customer();let ready=()=>{},release=()=>{};
  const entered=new Promise<void>(resolve=>{ready=resolve;}),hold=new Promise<void>(resolve=>{release=resolve;});
  const pending=withCustomerExportBudget(runtime,{actorId:sharedId,revalidate:async()=>true,expectedTenantId:a.tenantId,sessionId:a.sessionId},new AbortController().signal,async()=>{ready();await hold;return new Response("must stay private");});
  await entered;
  await inspector.query("DELETE FROM bm_auth.sessions WHERE id=$1",[a.sessionId]);
  release();const response=await pending;expect(response.status).toBe(409);expect(await response.text()).not.toContain("must stay private");
  // Current authority correctly refuses release after logout. Expire only this
  // test-owned abandoned lease so later global-admission tests remain isolated.
  await inspector.query("UPDATE bm.customer_export_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1",[a.tenantId]);
  expect(await consumeCustomerApiBudget(runtime,{sessionId:b.sessionId,locationId:b.locationId})).toMatchObject({allowed:true});
  expect((await readCustomerUsage(runtime,b.sessionId)).items.find(x=>x.resource==="exports")).toMatchObject({used_units:"0"});
 });
 it("fences an expired preparing export after another replica acquires the same tenant slot",async()=>{
  const a=await customer();let ready=()=>{},release=()=>{};
  const entered=new Promise<void>(resolve=>{ready=resolve;}),hold=new Promise<void>(resolve=>{release=resolve;});
  const pending=withCustomerExportBudget(runtime,{actorId:sharedId,revalidate:async()=>true,expectedTenantId:a.tenantId,sessionId:a.sessionId},new AbortController().signal,async()=>{ready();await hold;return new Response("stale holder bytes");});
  await entered;
  await inspector.query("UPDATE bm.customer_export_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1",[a.tenantId]);
  const newer=await acquireCustomerExportLease(runtime,{sessionId:a.sessionId,idempotencyKey:randomUUID()});
  expect(newer.allowed).toBe(true);release();const response=await pending;
  expect(response.status).toBe(409);expect(await response.text()).not.toContain("stale holder bytes");
  // The stale holder's cleanup must not release its replacement.
  expect(await acquireCustomerExportLease(runtime,{sessionId:a.sessionId,idempotencyKey:randomUUID()})).toMatchObject({allowed:false});
  if(newer.allowed)await releaseCustomerExportLease(runtime,{sessionId:a.sessionId,leaseId:newer.lease_id,leaseToken:newer.lease_token});
 });
 it("defaults existing uncommercialized tenants to measured unlimited usage and preserves exact large counters",async()=>{
  const a=await customer();const amount="9007199254740993";
  expect(await consumeCustomerBudget(runtime,{sessionId:a.sessionId,resource:"storage_bytes",units:amount,idempotencyKey:randomUUID(),locationId:a.locationId})).toMatchObject({allowed:true,state:"committed",units:amount});
  const usage=await readCustomerUsage(runtime,a.sessionId);expect(usage.coverage).toBe("instrumented_resource_requests");
  expect(usage.items.find(row=>row.resource==="storage_bytes")).toMatchObject({limit_units:null,used_units:amount,reserved_units:"0",policy_version:0});
 });
 it("enforces one atomic allowance across concurrent pools/attempts, preserves replay after exhaustion and refuses changed intent",async()=>{
  const a=await customer();await policy(a.tenantId,"ocr","10");
  const attempts=await Promise.all(Array.from({length:20},()=>consumeCustomerBudget(runtime,{sessionId:a.sessionId,resource:"ocr",units:"1",idempotencyKey:randomUUID(),locationId:a.locationId})));
  expect(attempts.filter(row=>row.allowed)).toHaveLength(10);expect(attempts.filter(row=>!row.allowed)).toHaveLength(10);
  const key=randomUUID();await policy(a.tenantId,"exports","1");
  const first=await consumeCustomerBudget(runtime,{sessionId:a.sessionId,resource:"exports",units:"1",idempotencyKey:key});
  expect(await consumeCustomerBudget(runtime,{sessionId:a.sessionId,resource:"exports",units:"1",idempotencyKey:key})).toMatchObject({allowed:true,state:"committed"});
  expect(first.allowed).toBe(true);
  expect(await consumeCustomerBudget(runtime,{sessionId:a.sessionId,resource:"exports",units:"1",idempotencyKey:randomUUID()})).toMatchObject({allowed:false});
  await expect(consumeCustomerBudget(runtime,{sessionId:a.sessionId,resource:"exports",units:"2",idempotencyKey:key})).rejects.toMatchObject({code:"BM409"});
  expect((await readCustomerUsage(runtime,a.sessionId)).items.find(row=>row.resource==="ocr")).toMatchObject({used_units:"10",reserved_units:"0"});
 });
 it("counts storage holds, releases interrupted intake and fences an expired holder after exact-intent rearm",async()=>{
  const a=await customer();await policy(a.tenantId,"storage_bytes","100");const key=randomUUID();
  const held=await reserveCustomerBudget(runtime,{sessionId:a.sessionId,resource:"storage_bytes",units:"80",idempotencyKey:key,locationId:a.locationId});
  if(!held.allowed)throw new Error("Expected storage hold");expect(held.warning).toBe(true);
  expect(await reserveCustomerBudget(runtime,{sessionId:a.sessionId,resource:"storage_bytes",units:"30",idempotencyKey:randomUUID()})).toMatchObject({allowed:false,retry_after_seconds:null});
  await inspector.query("UPDATE bm.customer_budget_reservations SET expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND id=$2",[a.tenantId,held.reservation_id]);
  const resumed=await reserveCustomerBudget(runtime,{sessionId:a.sessionId,resource:"storage_bytes",units:"80",idempotencyKey:key,locationId:a.locationId});
  if(!resumed.allowed)throw new Error("Expected resumed hold");expect(resumed.reservation_id).toBe(held.reservation_id);expect(resumed.lease_token).not.toBe(held.lease_token);
  await expect(finishCustomerBudget(runtime,{sessionId:a.sessionId,reservationId:held.reservation_id,leaseToken:held.lease_token,outcome:"commit"})).rejects.toMatchObject({code:"BM409"});
  await finishCustomerBudget(runtime,{sessionId:a.sessionId,reservationId:resumed.reservation_id,leaseToken:resumed.lease_token,outcome:"release"});
  expect((await readCustomerUsage(runtime,a.sessionId)).items.find(row=>row.resource==="storage_bytes")).toMatchObject({used_units:"0",reserved_units:"0"});
  const charged=await consumeCustomerBudget(runtime,{sessionId:a.sessionId,resource:"storage_bytes",units:"80",idempotencyKey:key,locationId:a.locationId});
  if(!charged.allowed)throw new Error("Expected rearmed charge");
  await expect(finishCustomerBudget(runtime,{sessionId:a.sessionId,reservationId:charged.reservation_id,leaseToken:charged.lease_token,outcome:"release"})).rejects.toMatchObject({code:"BM409"});
  expect((await readCustomerUsage(runtime,a.sessionId)).items.find(row=>row.resource==="storage_bytes")).toMatchObject({used_units:"80",reserved_units:"0"});
 });
 it("isolates identical retry keys and shared people across customers, rejects stale scope and current revocation",async()=>{
  const a=await customer(),b=await customer(),key=randomUUID();await policy(a.tenantId,"api_requests","1");await policy(b.tenantId,"api_requests","1");
  const ar=await consumeCustomerBudget(runtime,{sessionId:a.sessionId,resource:"api_requests",units:"1",idempotencyKey:key,locationId:a.locationId});
  const br=await consumeCustomerBudget(runtime,{sessionId:b.sessionId,resource:"api_requests",units:"1",idempotencyKey:key,locationId:b.locationId});
  if(!ar.allowed||!br.allowed)throw new Error("Expected independent customer charges");expect(ar.reservation_id).not.toBe(br.reservation_id);
  await expect(finishCustomerBudget(runtime,{sessionId:b.sessionId,reservationId:ar.reservation_id,leaseToken:ar.lease_token,outcome:"commit"})).rejects.toMatchObject({code:"BM404"});
  await expect(consumeCustomerBudget(runtime,{sessionId:b.sessionId,resource:"ocr",units:"1",idempotencyKey:randomUUID(),locationId:a.locationId})).rejects.toMatchObject({code:"BM404"});
  await inspector.query("UPDATE bm_auth.users SET status='suspended' WHERE id=$1",[sharedId]);
  await expect(consumeCustomerBudget(runtime,{sessionId:a.sessionId,resource:"api_requests",units:"1",idempotencyKey:key,locationId:a.locationId})).rejects.toMatchObject({code:"BM404"});
  await inspector.query("UPDATE bm_auth.users SET status='active' WHERE id=$1",[sharedId]);
  expect((await readCustomerUsage(runtime,b.sessionId)).items.find(row=>row.resource==="api_requests")).toMatchObject({used_units:"1"});
 });
 it("audits policy changes, rejects changed-key intent and refuses silently resetting a used period",async()=>{
  const a=await customer(),key=randomUUID(),input={sessionId:operatorSession,tenantId:a.tenantId,resource:"ocr" as const,limitUnits:"5",windowSeconds:86400,expectedVersion:0,idempotencyKey:key,reason:"Synthetic initial policy"};
  expect((await configureCustomerBudget(runtime,input)).version).toBe(1);expect((await configureCustomerBudget(runtime,input)).version).toBe(1);
  await expect(configureCustomerBudget(runtime,{...input,limitUnits:"6"})).rejects.toMatchObject({code:"BM409"});
  await consumeCustomerBudget(runtime,{sessionId:a.sessionId,resource:"ocr",units:"1",idempotencyKey:randomUUID()});
  await expect(policy(a.tenantId,"ocr","5",1,60)).rejects.toMatchObject({code:"BM409"});
  expect((await inspector.query("SELECT actor_user_id,reason FROM bm.customer_budget_policy_history WHERE tenant_id=$1",[a.tenantId])).rows).toEqual([{actor_user_id:operatorId,reason:input.reason}]);
 });
 it("grants no table access or generic quota finalization to a worker runtime",async()=>{
  const privileges=await inspector.query(`SELECT has_function_privilege('bm_worker','bm.customer_budget_finish(uuid,uuid,uuid,text)','EXECUTE') allowed,
   has_table_privilege('bm_worker','bm.customer_budget_reservations','SELECT') reads`);expect(privileges.rows[0]).toEqual({allowed:false,reads:false});
 });
 it("charges every API attempt atomically with bounded counters and no caller-controlled replay receipt",async()=>{
  const a=await customer();await policy(a.tenantId,"api_requests","10");
  const attempts=await Promise.all(Array.from({length:20},()=>consumeCustomerApiBudget(runtime,{sessionId:a.sessionId,locationId:a.locationId})));
  expect(attempts.filter(row=>row.allowed)).toHaveLength(10);expect(attempts.filter(row=>!row.allowed)).toHaveLength(10);
  expect((await readCustomerUsage(runtime,a.sessionId)).items.find(row=>row.resource==="api_requests")).toMatchObject({used_units:"10",reserved_units:"0"});
  expect((await inspector.query("SELECT count(*)::int n FROM bm.customer_budget_reservations WHERE tenant_id=$1 AND resource='api_requests'",[a.tenantId])).rows[0]?.n).toBe(0);
 });
 it("bounds outstanding intake and clears every crashed hold in the next admission sweep",async()=>{
  const a=await customer();const held=await Promise.all(Array.from({length:101},()=>reserveCustomerBudget(runtime,{sessionId:a.sessionId,resource:"storage_bytes",units:"1",idempotencyKey:randomUUID(),locationId:a.locationId})));
  expect(held.filter(row=>row.allowed)).toHaveLength(100);expect(held.filter(row=>!row.allowed)).toEqual([expect.objectContaining({reason:"busy",retry_after_seconds:5})]);
  await inspector.query("UPDATE bm.customer_budget_reservations SET expires_at=clock_timestamp()-interval '2 seconds' WHERE tenant_id=$1 AND state='reserved'",[a.tenantId]);
  // Deliberately simulate an imported state beyond the public outstanding-hold
  // bound. Its newest same-key receipt must be fenced/rearmed even though the
  // first housekeeping page visits only the hundred older holds.
  const newest=randomUUID(),newestKey=randomUUID(),oldToken=randomUUID();
  await inspector.query(`INSERT INTO bm.customer_budget_reservations(tenant_id,id,resource,bucket_start,actor_user_id,session_id,location_id,command_key,units,state,lease_token,expires_at)
   SELECT tenant_id,$2,resource,bucket_start,actor_user_id,session_id,location_id,$3,1,'reserved',$4,clock_timestamp()-interval '1 second'
   FROM bm.customer_budget_reservations WHERE tenant_id=$1 LIMIT 1`,[a.tenantId,newest,newestKey,oldToken]);
  await inspector.query("UPDATE bm.customer_budget_usage SET reserved_units=reserved_units+1 WHERE tenant_id=$1 AND resource='storage_bytes'",[a.tenantId]);
  const resumed=await consumeCustomerBudget(runtime,{sessionId:a.sessionId,resource:"storage_bytes",units:"1",idempotencyKey:newestKey,locationId:a.locationId});
  expect(resumed).toMatchObject({allowed:true,state:"committed"});if(!resumed.allowed)throw new Error("Expected exact receipt rearm");expect(resumed.lease_token).not.toBe(oldToken);
  expect((await readCustomerUsage(runtime,a.sessionId)).items.find(row=>row.resource==="storage_bytes")).toMatchObject({used_units:"1",reserved_units:"0"});
 });
});

describe("SV-05 shared export leases",()=>{
 it("keeps one slot per customer and allows the same person in another customer while one tenant is busy",async()=>{
  const a=await customer(),b=await customer();
  const held=await acquireCustomerExportLease(runtime,{sessionId:a.sessionId,idempotencyKey:randomUUID()});if(!held.allowed)throw new Error("Expected first export lease");
  expect(await acquireCustomerExportLease(runtime,{sessionId:a.sessionId,idempotencyKey:randomUUID()})).toMatchObject({allowed:false,reason:"person_busy"});
  const otherPerson=await provisionIdentity(runtime,{email:`other-export-${randomUUID()}@example.test`,name:"Other exporter",emailVerified:true});
  // A second owner-like member would still share the tenant's single slot. A
  // direct fixture here remains an explicit test membership, never an override.
  await inspector.query("INSERT INTO bm.tenant_memberships(tenant_id,id,user_id,role,status,protected_primary,activated_at) VALUES($1,$2,$3,'partner','active',false,clock_timestamp())",[a.tenantId,randomUUID(),otherPerson]);
  const otherSession=await session(otherPerson,a.tenantId);
  expect(await acquireCustomerExportLease(runtime,{sessionId:otherSession,idempotencyKey:randomUUID()})).toMatchObject({allowed:false,reason:"tenant_busy"});
  const independent=await acquireCustomerExportLease(runtime,{sessionId:b.sessionId,idempotencyKey:randomUUID()});if(!independent.allowed)throw new Error("Expected second customer's slot");
  const c=await customer();expect(await acquireCustomerExportLease(runtime,{sessionId:c.sessionId,idempotencyKey:randomUUID()})).toMatchObject({allowed:false,reason:"busy"});
  expect(await releaseCustomerExportLease(runtime,{sessionId:a.sessionId,leaseId:held.lease_id,leaseToken:held.lease_token})).toBe(true);
  expect(await releaseCustomerExportLease(runtime,{sessionId:b.sessionId,leaseId:independent.lease_id,leaseToken:independent.lease_token})).toBe(true);
 });
 it("expires crashed preparation, rotates the fence and rejects cross-customer or stale renewal/release",async()=>{
  const a=await customer(),b=await customer(),key=randomUUID();const old=await acquireCustomerExportLease(runtime,{sessionId:a.sessionId,idempotencyKey:key});if(!old.allowed)throw new Error("Expected lease");
  expect(await renewCustomerExportLease(runtime,{sessionId:a.sessionId,leaseId:old.lease_id,leaseToken:old.lease_token})).toBe(true);
  await inspector.query("UPDATE bm.customer_export_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[old.lease_id]);
  expect(await renewCustomerExportLease(runtime,{sessionId:a.sessionId,leaseId:old.lease_id,leaseToken:old.lease_token})).toBe(false);
  const fresh=await acquireCustomerExportLease(runtime,{sessionId:a.sessionId,idempotencyKey:key});if(!fresh.allowed)throw new Error("Expected reclaimed lease");
  expect(fresh.lease_id).toBe(old.lease_id);expect(fresh.lease_token).not.toBe(old.lease_token);
  expect(await releaseCustomerExportLease(runtime,{sessionId:a.sessionId,leaseId:old.lease_id,leaseToken:old.lease_token})).toBe(false);
  expect(await releaseCustomerExportLease(runtime,{sessionId:b.sessionId,leaseId:fresh.lease_id,leaseToken:fresh.lease_token})).toBe(false);
  expect(await releaseCustomerExportLease(runtime,{sessionId:a.sessionId,leaseId:fresh.lease_id,leaseToken:fresh.lease_token})).toBe(true);
  await selectSessionBusiness(runtime,a.sessionId,b.tenantId);
  expect(await releaseCustomerExportLease(runtime,{sessionId:a.sessionId,leaseId:fresh.lease_id,leaseToken:fresh.lease_token})).toBe(false);
 });
 it("serializes an uncommitted renewal with acquisition after the previously committed expiry",async()=>{
  const a=await customer(),initial=await acquireCustomerExportLease(runtime,{sessionId:a.sessionId,idempotencyKey:randomUUID()});
  if(!initial.allowed)throw new Error("Expected initial lease");
  await inspector.query("UPDATE bm.customer_export_leases SET expires_at=clock_timestamp()+interval '100 milliseconds' WHERE id=$1",[initial.lease_id]);
  const renewing=await runtime.connect();let renewed=false;
  try{
   await renewing.query("BEGIN; SET LOCAL ROLE bm_app");
   expect((await renewing.query("SELECT bm.customer_export_lease_renew($1,$2,$3,120) result",[a.sessionId,initial.lease_id,initial.lease_token])).rows[0]?.result).toBe(true);
   await new Promise(resolve=>setTimeout(resolve,150));
   let completed=false;
   const competing=acquireCustomerExportLease(runtime,{sessionId:a.sessionId,idempotencyKey:randomUUID()}).then(result=>{completed=true;return result;});
   await new Promise(resolve=>setTimeout(resolve,30));
   expect(completed).toBe(false);
   await renewing.query("COMMIT");renewed=true;
   expect(await competing).toMatchObject({allowed:false,reason:"person_busy"});
  }finally{if(!renewed)await renewing.query("ROLLBACK");renewing.release();
   await releaseCustomerExportLease(runtime,{sessionId:a.sessionId,leaseId:initial.lease_id,leaseToken:initial.lease_token});}
 });
});
