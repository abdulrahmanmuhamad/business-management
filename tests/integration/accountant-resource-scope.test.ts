import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll,beforeAll,describe,expect,it } from "vitest";
import {
 acquireCustomerExportLease,configureCustomerBudget,consumeCustomerApiBudget,consumeCustomerBudget,createDatabasePool,
 createTenantFoundation,inviteAccountant,listAccountants,provisionIdentity,provisionTenantPrimaryOwner,readAccountantMe,
 readCustomerUsage,redeemEnrollmentInvitation,releaseCustomerExportLease,removeAccountant,renewCustomerExportLease,reserveCustomerBudget
} from "../../packages/database/src/index.js";

if(existsSync(".env"))process.loadEnvFile(".env");
const runtimeUrl=process.env.TEST_DATABASE_URL,migrationUrl=process.env.TEST_MIGRATION_DATABASE_URL;
if(!runtimeUrl||!migrationUrl)throw new Error("Accountant resource tests require isolated database URLs.");
const runtime=createDatabasePool(runtimeUrl),inspector=createDatabasePool(migrationUrl);
let operatorSession:string,sharedId:string,sharedSession:string,ownerBSession:string;
let a:{tenantId:string;locationId:string},b:{tenantId:string;locationId:string};
const sharedEmail=`accountant-resource-${randomUUID()}@example.test`;
async function session(user:string,tenantId?:string){const id=randomUUID();await inspector.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
 VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`,[id,user,randomUUID().replaceAll("-","")+randomUUID().replaceAll("-",""),tenantId??null]);return id;}
async function customer(owner:string){const tenantId=randomUUID(),locationId=randomUUID();await createTenantFoundation(runtime,{tenantId,locationId,legalEntityId:randomUUID(),tenantName:`Synthetic accountant tenant ${tenantId}`,legalEntityName:"Synthetic LLC",locationName:"Synthetic store",locationType:"restaurant",timezone:"UTC",currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"00:00:00"});await provisionTenantPrimaryOwner(runtime,tenantId,owner);return{tenantId,locationId};}
beforeAll(async()=>{
 const operator=await provisionIdentity(runtime,{email:`accountant-resource-operator-${randomUUID()}@example.test`,name:"Synthetic operator",emailVerified:true});await inspector.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)",[operator]);operatorSession=await session(operator);
 sharedId=await provisionIdentity(runtime,{email:sharedEmail,name:"Owner A and accountant B",emailVerified:true});
 const ownerB=await provisionIdentity(runtime,{email:`accountant-resource-ownerB-${randomUUID()}@example.test`,name:"Unrelated owner B",emailVerified:true});
 a=await customer(sharedId);b=await customer(ownerB);sharedSession=await session(sharedId,a.tenantId);ownerBSession=await session(ownerB,b.tenantId);
 const invitation=await inviteAccountant(runtime,{sessionId:ownerBSession,email:sharedEmail,expiresInHours:24,idempotencyKey:randomUUID(),scope:{legal_entities:[],locations:[b.locationId],areas:["sales"],show_pay_rates:false,ends_on:null}});
 expect(await redeemEnrollmentInvitation(runtime,sharedSession,invitation.secret,randomUUID())).toMatchObject({accountant:true,state:"redeemed"});
 for(const[t,limit]of [[a.tenantId,"2"],[b.tenantId,"1"]] as const)await configureCustomerBudget(runtime,{sessionId:operatorSession,tenantId:t,resource:"exports",limitUnits:limit,windowSeconds:86400,expectedVersion:0,idempotencyKey:randomUUID(),reason:"Synthetic customer export budget"});
});
afterAll(async()=>{await runtime.end();await inspector.end();});

describe("SV-05 explicit accountant resource context",()=>{
 it("charges canonical accountant B independently of the same person's selected owner membership A",async()=>{
  expect(await readAccountantMe(runtime,sharedSession)).toMatchObject({accountant:true});const key=randomUUID();
  const member=await consumeCustomerBudget(runtime,{sessionId:sharedSession,resource:"exports",units:"1",idempotencyKey:key,locationId:a.locationId});
  const accountant=await consumeCustomerBudget(runtime,{sessionId:sharedSession,scope:"accountant",resource:"exports",units:"1",idempotencyKey:key,locationId:b.locationId});
  if(!member.allowed||!accountant.allowed)throw new Error("Expected independent owner/accountant quotas");expect(member.reservation_id).not.toBe(accountant.reservation_id);
  expect(await consumeCustomerBudget(runtime,{sessionId:sharedSession,scope:"accountant",resource:"exports",units:"1",idempotencyKey:key,locationId:b.locationId})).toMatchObject({allowed:true,state:"committed"});
  expect((await readCustomerUsage(runtime,sharedSession)).items.find(row=>row.resource==="exports")).toMatchObject({used_units:"1"});
  expect((await readCustomerUsage(runtime,ownerBSession)).items.find(row=>row.resource==="exports")).toMatchObject({used_units:"1"});
  expect((await inspector.query("SELECT selected_tenant_id FROM bm_auth.sessions WHERE id=$1",[sharedSession])).rows[0]?.selected_tenant_id).toBe(a.tenantId);
  expect((await inspector.query("SELECT count(*)::int n FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2",[b.tenantId,sharedId])).rows[0]?.n).toBe(0);
 });
 it("refuses wrong-location scope and forbids accountant OCR/storage admission",async()=>{
  await expect(consumeCustomerBudget(runtime,{sessionId:sharedSession,scope:"accountant",resource:"exports",units:"1",idempotencyKey:randomUUID(),locationId:a.locationId})).rejects.toMatchObject({code:"BM404"});
  await expect(consumeCustomerBudget(runtime,{sessionId:sharedSession,resource:"exports",units:"1",idempotencyKey:randomUUID(),locationId:b.locationId})).rejects.toMatchObject({code:"BM404"});
  for(const resource of ["ocr","storage_bytes"] as const)await expect(reserveCustomerBudget(runtime,{sessionId:sharedSession,scope:"accountant",resource,units:"1",idempotencyKey:randomUUID(),locationId:b.locationId})).rejects.toMatchObject({code:"BM403"});
 });
 it("allows export slots in A and B concurrently for one actual identity and fences a wrong scope",async()=>{
  const member=await acquireCustomerExportLease(runtime,{sessionId:sharedSession,idempotencyKey:randomUUID()});
  const accountant=await acquireCustomerExportLease(runtime,{sessionId:sharedSession,scope:"accountant",idempotencyKey:randomUUID()});
  if(!member.allowed||!accountant.allowed)throw new Error("Expected one slot in each independent customer");
  expect(member).toMatchObject({tenant_id:a.tenantId});
  expect(accountant).toMatchObject({tenant_id:b.tenantId});
  try{
   expect(await renewCustomerExportLease(runtime,{sessionId:sharedSession,scope:"accountant",leaseId:accountant.lease_id,leaseToken:accountant.lease_token})).toBe(true);
   expect(await releaseCustomerExportLease(runtime,{sessionId:sharedSession,leaseId:accountant.lease_id,leaseToken:accountant.lease_token})).toBe(false);
  }finally{
   expect(await releaseCustomerExportLease(runtime,{sessionId:sharedSession,leaseId:member.lease_id,leaseToken:member.lease_token})).toBe(true);
   expect(await releaseCustomerExportLease(runtime,{sessionId:sharedSession,scope:"accountant",leaseId:accountant.lease_id,leaseToken:accountant.lease_token})).toBe(true);
  }
 });
 it("supports an accountant without any selected membership and rechecks explicit removal",async()=>{
  const pendingSession=await session(sharedId);
  expect(await consumeCustomerApiBudget(runtime,{sessionId:pendingSession,scope:"accountant",locationId:b.locationId})).toMatchObject({allowed:true});
  await expect(consumeCustomerApiBudget(runtime,{sessionId:pendingSession,locationId:b.locationId})).rejects.toMatchObject({code:"BM404"});
  const access=(await listAccountants(runtime,ownerBSession)).items.find(row=>row.email===sharedEmail);if(!access)throw new Error("Expected accepted accountant access");
  await removeAccountant(runtime,{sessionId:ownerBSession,id:access.id,version:access.version});
  await expect(consumeCustomerApiBudget(runtime,{sessionId:sharedSession,scope:"accountant",locationId:b.locationId})).rejects.toMatchObject({code:"BM404"});
  await expect(acquireCustomerExportLease(runtime,{sessionId:sharedSession,scope:"accountant",idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"BM404"});
  expect(await consumeCustomerApiBudget(runtime,{sessionId:sharedSession,locationId:a.locationId})).toMatchObject({allowed:true});
 });
});
