import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { addTenantMembership,assignLocation,createDatabasePool,createManagerAdvance,createTenantFoundation,
 getAuthorizedAdvance,listOwnAdvances,provisionIdentity,provisionTenantPrimaryOwner,withApplicationTransaction } from "../../packages/database/src/index.js";

if(existsSync(".env"))process.loadEnvFile(".env");
const runtimeUrl=process.env.TEST_DATABASE_URL,migrationUrl=process.env.TEST_MIGRATION_DATABASE_URL;
if(!runtimeUrl||!migrationUrl)throw new Error("Manager advance note regression requires isolated test URLs.");
const runtime=createDatabasePool(runtimeUrl),inspector=createDatabasePool(migrationUrl);
const tenant=randomUUID(),location=randomUUID();let ownerId:string,ownerSession:string,subjectSession:string,otherSession:string,assignmentId:string;
async function session(user:string){const id=randomUUID();await inspector.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
 VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`,[id,user,randomUUID().replaceAll("-","")+randomUUID().replaceAll("-",""),tenant]);return id;}
async function employee(){const user=await provisionIdentity(runtime,{email:`manager-note-${randomUUID()}@example.test`,name:"Synthetic employee",emailVerified:true});
 const membership=await addTenantMembership(runtime,{tenantId:tenant,actorUserId:ownerId,subjectUserId:user,role:"employee",idempotencyKey:randomUUID()});
 const assignment=await assignLocation(runtime,{tenantId:tenant,actorUserId:ownerId,membershipId:membership,locationId:location,role:"employee",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});return{assignment,session:await session(user)};}
async function revision(advance:string){const client=await inspector.connect();try{await client.query("BEGIN;SET LOCAL ROLE bm_queue_executor");await client.query("SELECT set_config('app.tenant_id',$1,true)",[tenant]);
 const result=await client.query("SELECT reason,actor_user_id,action FROM bm.payroll_advance_revisions WHERE tenant_id=$1 AND advance_id=$2 ORDER BY version",[tenant,advance]);await client.query("COMMIT");return result.rows;
 }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}}
const request=(key=randomUUID(),notes?:string)=>({sessionId:ownerSession,locationId:location,employeeLocationId:assignmentId,
 amount:{currency:"USD",minorUnits:"3500"},idempotencyKey:key,...(notes===undefined?{}:{notes})});
beforeAll(async()=>{await createTenantFoundation(runtime,{tenantId:tenant,legalEntityId:randomUUID(),locationId:location,tenantName:"Synthetic manager notes",legalEntityName:"Synthetic LLC",locationName:"Synthetic store",locationType:"restaurant",timezone:"UTC",currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"00:00:00"});
 ownerId=await provisionIdentity(runtime,{email:`manager-note-owner-${randomUUID()}@example.test`,name:"Synthetic owner",emailVerified:true});await provisionTenantPrimaryOwner(runtime,tenant,ownerId);ownerSession=await session(ownerId);
 const subject=await employee();subjectSession=subject.session;assignmentId=subject.assignment;otherSession=(await employee()).session;});
afterAll(async()=>{await runtime.end();await inspector.end();});

describe("accepted manager-recorded advance notes",()=>{
 it("preserves exact private notes for the owner and subject, with no unrelated employee access",async()=>{
  const notes="  Synthetic manager advance\nPreserve exact text  ",created=await createManagerAdvance(runtime,request(randomUUID(),notes));
  expect(created).toMatchObject({notes,state:"approved",source:"manager_recorded"});
  expect(await revision(created.id)).toEqual([{reason:notes,actor_user_id:ownerId,action:"manager_created"}]);
  expect((await listOwnAdvances(runtime,{sessionId:subjectSession})).items.find(row=>row.id===created.id)?.notes).toBe(notes);
  expect(await getAuthorizedAdvance(runtime,{sessionId:otherSession,advanceId:created.id})).toBeNull();
 });
 it("serializes concurrent same-key creates and refuses altered note intent",async()=>{
  const input=request(randomUUID(),"One original manager note"),[a,b]=await Promise.all([createManagerAdvance(runtime,input),createManagerAdvance(runtime,input)]);
  expect(a.id).toBe(b.id);expect(a.notes).toBe(input.notes);expect(await revision(a.id)).toHaveLength(1);
  await expect(createManagerAdvance(runtime,{...input,notes:"Different manager note"})).rejects.toMatchObject({conflictKind:"IDEMPOTENCY_CONFLICT"});
 });
 it("converges a race of differing notes to one unchanged canonical revision",async()=>{
  const key=randomUUID(),a=request(key,"Race note A"),b=request(key,"Race note B"),results=await Promise.allSettled([createManagerAdvance(runtime,a),createManagerAdvance(runtime,b)]);
  const wins=results.filter(row=>row.status==="fulfilled");expect(wins).toHaveLength(1);expect(results.filter(row=>row.status==="rejected")).toHaveLength(1);
  const win=wins[0];if(win?.status!=="fulfilled")throw new Error("Expected one manager advance winner");
  expect(await revision(win.value.id)).toEqual([{reason:win.value.notes,actor_user_id:ownerId,action:"manager_created"}]);expect([a.notes,b.notes]).toContain(win.value.notes);
 });
 it("keeps the legacy seven-argument/no-note receipt and rechecks the current creating account",async()=>{
  const input=request(),old=await withApplicationTransaction(runtime,async client=>(await client.query<{result:{id:string}}>("SELECT bm.create_manager_advance($1,NULL::uuid,$2,$3,$4,$5,$6) result",[input.sessionId,input.locationId,input.employeeLocationId,input.amount.minorUnits,input.amount.currency,input.idempotencyKey])).rows[0]?.result);
  expect((await createManagerAdvance(runtime,input)).id).toBe(old?.id);
  await expect(createManagerAdvance(runtime,{...input,notes:"Added later"})).rejects.toMatchObject({conflictKind:"IDEMPOTENCY_CONFLICT"});
  await inspector.query("UPDATE bm_auth.users SET status='suspended' WHERE id=$1",[ownerId]);
  await expect(createManagerAdvance(runtime,input)).rejects.toMatchObject({code:"BM403"});
 });
});
