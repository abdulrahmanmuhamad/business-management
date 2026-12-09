import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll,beforeAll,describe,expect,it } from "vitest";
import {
  addTenantMembership,assignLocation,createDatabasePool,createTenantFoundation,decideEmployeeAdvance,delegatePermission,
  getAuthorizedAdvance,listOwnAdvances,provisionIdentity,provisionTenantPrimaryOwner,readPayAdvances,requestOwnAdvance,
  withApplicationTransaction
} from "../../packages/database/src/index.js";

if(existsSync(".env"))process.loadEnvFile(".env");
const runtimeUrl=process.env.TEST_DATABASE_URL,migrationUrl=process.env.TEST_MIGRATION_DATABASE_URL;
if(!runtimeUrl||!migrationUrl)throw new Error("Advance note regression requires isolated test URLs.");
const runtime=createDatabasePool(runtimeUrl),inspector=createDatabasePool(migrationUrl);
const tenant=randomUUID(),location=randomUUID();let ownerId:string,ownerSession:string,employeeSession:string,assignmentId:string,employeeMember:string,otherSession:string,managerSession:string;
async function session(user:string){const id=randomUUID();await inspector.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
 VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`,[id,user,randomUUID().replaceAll("-","")+randomUUID().replaceAll("-",""),tenant]);return id;}
async function person(role:"employee"|"manager"){const user=await provisionIdentity(runtime,{email:`advance-${randomUUID()}@example.test`,name:`Synthetic ${role}`,emailVerified:true});
 const membership=await addTenantMembership(runtime,{tenantId:tenant,actorUserId:ownerId,subjectUserId:user,role,idempotencyKey:randomUUID()});
 const assignment=await assignLocation(runtime,{tenantId:tenant,actorUserId:ownerId,membershipId:membership,locationId:location,role,activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
 return{membership,assignment,session:await session(user)};}
async function inspect(sql: string, values: readonly unknown[]) {
 const client=await inspector.connect();
 try { await client.query("BEGIN; SET LOCAL ROLE bm_queue_executor");await client.query("SELECT set_config('app.tenant_id',$1,true)",[tenant]);
  const result=await client.query(sql,[...values]);await client.query("COMMIT");return result;
 } catch(error) { await client.query("ROLLBACK");throw error; } finally {client.release();}
}
const request=(key=randomUUID(),notes?:string)=>({sessionId:employeeSession,employeeLocationId:assignmentId,amount:{currency:"USD",minorUnits:"2500"},requestedDate:new Date().toISOString().slice(0,10),idempotencyKey:key,...(notes===undefined?{}:{notes})});
beforeAll(async()=>{
 await createTenantFoundation(runtime,{tenantId:tenant,legalEntityId:randomUUID(),locationId:location,tenantName:"Synthetic private advance notes",legalEntityName:"Synthetic LLC",locationName:"Synthetic store",locationType:"restaurant",timezone:"UTC",currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"00:00:00"});
 ownerId=await provisionIdentity(runtime,{email:`advance-owner-${randomUUID()}@example.test`,name:"Synthetic owner",emailVerified:true});await provisionTenantPrimaryOwner(runtime,tenant,ownerId);ownerSession=await session(ownerId);
 const employee=await person("employee");employeeSession=employee.session;assignmentId=employee.assignment;employeeMember=employee.membership;
 otherSession=(await person("employee")).session;
 const manager=await person("manager");managerSession=manager.session;
 await delegatePermission(runtime,{tenantId:tenant,actorUserId:ownerId,subjectMembershipId:manager.membership,grant:{locationId:location,feature:"operations",actions:["view"],fields:["payroll","operations.*"],canDelegate:false},idempotencyKey:randomUUID()});
});
afterAll(async()=>{await runtime.end();await inspector.end();});

describe("FX-06 confirmed advance save preserves the submitted private note",()=>{
 it("stores exact notes in the immutable first revision and returns them only through existing authorized projections",async()=>{
  const notes="  Synthetic private advance\nSecond line محفوظ  ",created=await requestOwnAdvance(runtime,request(randomUUID(),notes));
  expect(created.notes).toBe(notes);
  expect((await inspect("SELECT reason,actor_kind,action,version FROM bm.payroll_advance_revisions WHERE tenant_id=$1 AND advance_id=$2 ORDER BY version",[tenant,created.id])).rows).toEqual([{reason:notes,actor_kind:"user",action:"requested",version:1}]);
  expect((await listOwnAdvances(runtime,{sessionId:employeeSession})).items.find(row=>row.id===created.id)?.notes).toBe(notes);
  expect((await getAuthorizedAdvance(runtime,{sessionId:ownerSession,advanceId:created.id}))?.notes).toBe(notes);
  expect((await readPayAdvances(runtime,{sessionId:ownerSession})).waiting.find(row=>row.id===created.id)?.reason).toBe(notes);
  expect((await listOwnAdvances(runtime,{sessionId:otherSession})).items.some(row=>row.id===created.id)).toBe(false);
  expect(await getAuthorizedAdvance(runtime,{sessionId:otherSession,advanceId:created.id})).toBeNull();
  expect(await getAuthorizedAdvance(runtime,{sessionId:managerSession,advanceId:created.id})).toBeNull();
 });
 it("converges same-key retries and refuses a changed note without replacing original history",async()=>{
  const input=request(randomUUID(),"First original note");
  const results=await Promise.all([requestOwnAdvance(runtime,input),requestOwnAdvance(runtime,input)]);
  expect(results[0]?.id).toBe(results[1]?.id);expect(results[0]?.notes).toBe(input.notes);
  await expect(requestOwnAdvance(runtime,{...input,notes:"Changed after unknown result"})).rejects.toMatchObject({conflictKind:"IDEMPOTENCY_CONFLICT"});
  expect((await inspect("SELECT count(*)::int n FROM bm.payroll_advance_revisions WHERE tenant_id=$1 AND advance_id=$2",[tenant,results[0]?.id])).rows[0]?.n).toBe(1);
 });
 it("allows only one concurrently different note with one key and retains the winning exact note",async()=>{
  const key=randomUUID(),a=request(key,"Concurrent note A"),b=request(key,"Concurrent note B");
  const results=await Promise.allSettled([requestOwnAdvance(runtime,a),requestOwnAdvance(runtime,b)]);
  const wins=results.filter(result=>result.status==="fulfilled");expect(wins).toHaveLength(1);expect(results.filter(result=>result.status==="rejected")).toHaveLength(1);
  const win=wins[0];if(win?.status!=="fulfilled")throw new Error("Expected one winning advance");
  const stored=(await inspect("SELECT reason FROM bm.payroll_advance_revisions WHERE tenant_id=$1 AND advance_id=$2 AND version=1",[tenant,win.value.id])).rows[0]?.reason;
  expect([a.notes,b.notes]).toContain(stored);expect(win.value.notes).toBe(stored);
 });
 it("preserves no-note legacy RPC/receipt compatibility and rejects an added note against that original command",async()=>{
  const input=request();
  const old=await withApplicationTransaction(runtime,async client=>(await client.query<{result:{id:string}}>("SELECT bm.request_own_advance($1,$2,$3,$4,$5::date,$6) result",[input.sessionId,input.employeeLocationId,input.amount.minorUnits,input.amount.currency,input.requestedDate,input.idempotencyKey])).rows[0]?.result);
  expect((await requestOwnAdvance(runtime,input)).id).toBe(old?.id);
  await expect(requestOwnAdvance(runtime,{...input,notes:"A newly added note"})).rejects.toMatchObject({conflictKind:"IDEMPOTENCY_CONFLICT"});
  expect((await requestOwnAdvance(runtime,{...input,notes:""})).id).toBe(old?.id);
 });
 it("keeps a later decision reason separate and rechecks current author authority on replay",async()=>{
  const input=request(randomUUID(),"Original request remains private"),created=await requestOwnAdvance(runtime,input);
  const decision=await decideEmployeeAdvance(runtime,{sessionId:ownerSession,advanceId:created.id,expectedVersion:1,decision:"approve",reason:"Later approval explanation",idempotencyKey:randomUUID()});
  expect(decision.notes).toBe(input.notes);
  expect((await inspect("SELECT reason FROM bm.payroll_advance_revisions WHERE tenant_id=$1 AND advance_id=$2 ORDER BY version",[tenant,created.id])).rows.map(row=>row.reason)).toEqual([input.notes,"Later approval explanation"]);
  await inspect("UPDATE bm.tenant_memberships SET status='suspended',version=version+1 WHERE tenant_id=$1 AND id=$2",[tenant,employeeMember]);
  await expect(requestOwnAdvance(runtime,input)).rejects.toMatchObject({code:"BM403"});
 });
});
