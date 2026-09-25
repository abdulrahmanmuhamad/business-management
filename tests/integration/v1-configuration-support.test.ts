import { createHash,randomBytes,randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll,beforeAll,describe,expect,it } from "vitest";
import {
  activateSupportGrantSession,addTenantMembership,approveOrExtendSupportGrant,assignLocation,
  createDatabasePool,createSupportInvitation,createTenantFoundation,delegatePermission,
  findVerifiedAdministrator,getSalesCategoryHistory,listOwnSupportGrants,listSalesCategories,
  mutateSalesCategory,provisionIdentity,provisionTenantPrimaryOwner,redeemSupportInvitation,
  resolvePolicyContext,revokeSupportInvitation
} from "../../packages/database/src/index.js";

if(existsSync(".env"))process.loadEnvFile(".env");
const runtimeUrl=process.env.TEST_DATABASE_URL,migrationUrl=process.env.TEST_MIGRATION_DATABASE_URL;
if(!runtimeUrl||!migrationUrl)throw new Error("V1 configuration tests require test database URLs.");
const runtime=createDatabasePool(runtimeUrl),inspector=createDatabasePool(migrationUrl);
let tenantId:string,locationId:string,ownerId:string,ownerSession:string,managerSession:string,managerGrantId:string;
let adminId:string,adminSession:string,otherAdminId:string,otherAdminSession:string;
async function session(userId:string,tenantId?:string){const id=randomUUID();await inspector.query(`INSERT INTO bm_auth.sessions
 (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES
 ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
 [id,userId,randomUUID().replaceAll("-","")+randomUUID().replaceAll("-",""),tenantId??null]);return id}

beforeAll(async()=>{tenantId=randomUUID();locationId=randomUUID();const legalEntityId=randomUUID();
 await createTenantFoundation(runtime,{tenantId,legalEntityId,locationId,tenantName:"Configuration tenant",legalEntityName:"Entity",
  locationName:"Store",locationType:"gas_station",timezone:"UTC",currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"00:00:00"});
 ownerId=await provisionIdentity(runtime,{email:`owner-${randomUUID()}@example.test`,name:"Owner",emailVerified:true});
 await provisionTenantPrimaryOwner(runtime,tenantId,ownerId);ownerSession=await session(ownerId,tenantId);
 const managerId=await provisionIdentity(runtime,{email:`manager-${randomUUID()}@example.test`,name:"Manager",emailVerified:true});
 const membershipId=await addTenantMembership(runtime,{tenantId,actorUserId:ownerId,subjectUserId:managerId,role:"manager",idempotencyKey:randomUUID()});
 await assignLocation(runtime,{tenantId,actorUserId:ownerId,membershipId,locationId,role:"manager",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
 managerGrantId=await delegatePermission(runtime,{tenantId,actorUserId:ownerId,subjectMembershipId:membershipId,
  grant:{locationId,feature:"sales_categories",actions:["view","edit"],fields:["*"],canDelegate:false},idempotencyKey:randomUUID()});
 managerSession=await session(managerId,tenantId);
 adminId=await provisionIdentity(runtime,{email:`admin-${randomUUID()}@example.test`,name:"Addressed Admin",emailVerified:true});
 otherAdminId=await provisionIdentity(runtime,{email:`admin-${randomUUID()}@example.test`,name:"Other Admin",emailVerified:true});
 await inspector.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1),($2)",[adminId,otherAdminId]);
 adminSession=await session(adminId);otherAdminSession=await session(otherAdminId);
});
afterAll(async()=>{await runtime.end();await inspector.end()});

describe("V1 sales category configuration",()=>{
 it("uses one functional grant for later categories while location scope cannot change definitions",async()=>{
  const created=await mutateSalesCategory(runtime,{sessionId:ownerSession,locationId,action:"create",label:"Fuel",idempotencyKey:randomUUID()});
  expect((await listSalesCategories(runtime,{sessionId:managerSession,locationId})).items).toContainEqual(expect.objectContaining({id:created.id,label:"Fuel"}));
  await expect(mutateSalesCategory(runtime,{sessionId:managerSession,locationId,categoryId:created.id,action:"rename",label:"Motor fuel",expectedVersion:created.version,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"BM403"});
  const hidden=await mutateSalesCategory(runtime,{sessionId:managerSession,locationId,categoryId:created.id,action:"availability",available:false,expectedVersion:created.location_version,idempotencyKey:randomUUID()});
  expect(hidden.available).toBe(false);
  const later=await mutateSalesCategory(runtime,{sessionId:ownerSession,locationId,action:"create",label:"Prepared food",idempotencyKey:randomUUID()});
  expect((await listSalesCategories(runtime,{sessionId:managerSession,locationId})).items.map(item=>item.id)).toContain(later.id);
 });
 it("retains definition history and rechecks revoked authority",async()=>{const item=(await listSalesCategories(runtime,{sessionId:ownerSession,locationId})).items[0];if(!item)throw new Error("Expected seeded category");
  const renamed=await mutateSalesCategory(runtime,{sessionId:ownerSession,locationId,categoryId:item.id,action:"rename",label:"Fuel sales",expectedVersion:item.version,idempotencyKey:randomUUID()});
  await mutateSalesCategory(runtime,{sessionId:ownerSession,locationId,categoryId:item.id,action:"deactivate",expectedVersion:renamed.version,idempotencyKey:randomUUID()});
  expect((await getSalesCategoryHistory(runtime,{sessionId:ownerSession,locationId,categoryId:item.id})).definitions).toHaveLength(3);
  await inspector.query("UPDATE bm.permission_grants SET revoked_at=transaction_timestamp(),version=version+1 WHERE id=$1",[managerGrantId]);
  await expect(listSalesCategories(runtime,{sessionId:managerSession,locationId})).rejects.toMatchObject({code:"BM403"});
 });
 it("serializes competing configuration changes",async()=>{const created=await mutateSalesCategory(runtime,{sessionId:ownerSession,locationId,action:"create",label:"Race category",idempotencyKey:randomUUID()});
  const outcomes=await Promise.allSettled([
   mutateSalesCategory(runtime,{sessionId:ownerSession,locationId,categoryId:created.id,action:"rename",label:"Race winner A",expectedVersion:created.version,idempotencyKey:randomUUID()}),
   mutateSalesCategory(runtime,{sessionId:ownerSession,locationId,categoryId:created.id,action:"rename",label:"Race winner B",expectedVersion:created.version,idempotencyKey:randomUUID()})]);
  expect(outcomes.filter(result=>result.status==="fulfilled")).toHaveLength(1);expect(outcomes.filter(result=>result.status==="rejected")).toHaveLength(1);
 });
});

describe("V1 support invitation bootstrap",()=>{
 const scope=()=>({locationIds:[locationId],mode:"READ_ONLY" as const,recordTypes:["operations"] as const,
  actions:["view"] as const,fields:[] as const,startsAt:new Date(Date.now()-60_000).toISOString(),endsAt:new Date(Date.now()+3_600_000).toISOString(),notes:"Scoped diagnosis"});
 it("finds only an exact verified administrator and binds redemption to that identity",async()=>{
  const email=(await inspector.query<{email:string}>("SELECT email FROM bm_auth.users WHERE id=$1",[adminId])).rows[0]?.email;if(!email)throw new Error("Expected administrator identity");
  const found=await findVerifiedAdministrator(runtime,{sessionId:ownerSession,email});expect(found?.id).toBe(adminId);
  const secret=randomBytes(32),tokenHash=createHash("sha256").update(secret).digest(),key=randomUUID(),requestedScope=scope();
  const invitation=await createSupportInvitation(runtime,{sessionId:ownerSession,administratorId:adminId,...requestedScope,tokenHash,idempotencyKey:key});
  const replay=await createSupportInvitation(runtime,{sessionId:ownerSession,administratorId:adminId,...requestedScope,tokenHash,idempotencyKey:key});expect(replay.id).toBe(invitation.id);
  await expect(redeemSupportInvitation(runtime,{sessionId:otherAdminSession,invitationId:invitation.id,tokenHash,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"BM404"});
  const redemptionKey=randomUUID(),grant=await redeemSupportInvitation(runtime,{sessionId:adminSession,invitationId:invitation.id,tokenHash,idempotencyKey:redemptionKey});expect(grant.state).toBe("requested");
  expect((await redeemSupportInvitation(runtime,{sessionId:adminSession,invitationId:invitation.id,tokenHash,idempotencyKey:redemptionKey})).id).toBe(grant.id);
  expect((await resolvePolicyContext(runtime,adminId)).pending).toBe(true);
  const approved=await approveOrExtendSupportGrant(runtime,{sessionId:ownerSession,grantId:grant.id,expectedVersion:grant.version,
   startsAt:grant.starts_at,endsAt:grant.ends_at,actions:grant.actions,fields:grant.fields,mode:grant.mode,recordTypes:grant.record_types,idempotencyKey:randomUUID()});
  expect(approved.state).toBe("approved");expect((await resolvePolicyContext(runtime,adminId)).pending).toBe(true);
  expect((await listOwnSupportGrants(runtime,{sessionId:adminSession})).items[0]?.id).toBe(grant.id);
  await activateSupportGrantSession(runtime,{sessionId:adminSession,grantId:grant.id});
  const selected=await inspector.query("SELECT selected_tenant_id,selected_support_grant_id FROM bm_auth.sessions WHERE id=$1",[adminSession]);
  expect(selected.rows[0]).toMatchObject({selected_tenant_id:tenantId,selected_support_grant_id:grant.id});
 });
 it("prevents redemption after owner revocation",async()=>{const secret=randomBytes(32),tokenHash=createHash("sha256").update(secret).digest();
  const invitation=await createSupportInvitation(runtime,{sessionId:ownerSession,administratorId:otherAdminId,...scope(),tokenHash,idempotencyKey:randomUUID()});
  await revokeSupportInvitation(runtime,{sessionId:ownerSession,invitationId:invitation.id,expectedVersion:invitation.version,idempotencyKey:randomUUID()});
  await expect(redeemSupportInvitation(runtime,{sessionId:otherAdminSession,invitationId:invitation.id,tokenHash,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"BM409"});
 });
 it("serializes redemption against revocation and rejects expiry without side effects",async()=>{const raceSecret=randomBytes(32),raceHash=createHash("sha256").update(raceSecret).digest();
  const race=await createSupportInvitation(runtime,{sessionId:ownerSession,administratorId:otherAdminId,...scope(),tokenHash:raceHash,idempotencyKey:randomUUID()});
  const outcomes=await Promise.allSettled([
   redeemSupportInvitation(runtime,{sessionId:otherAdminSession,invitationId:race.id,tokenHash:raceHash,idempotencyKey:randomUUID()}),
   revokeSupportInvitation(runtime,{sessionId:ownerSession,invitationId:race.id,expectedVersion:race.version,idempotencyKey:randomUUID()})]);
  expect(outcomes.filter(result=>result.status==="fulfilled")).toHaveLength(1);
  const expiredSecret=randomBytes(32),expiredHash=createHash("sha256").update(expiredSecret).digest();
  const expired=await createSupportInvitation(runtime,{sessionId:ownerSession,administratorId:otherAdminId,...scope(),tokenHash:expiredHash,idempotencyKey:randomUUID()});
  await inspector.query("UPDATE bm.support_invitations SET issued_at=transaction_timestamp()-interval '25 hours',expires_at=transaction_timestamp()-interval '1 hour' WHERE id=$1",[expired.id]);
  const before=await inspector.query<{count:string}>("SELECT count(*) FROM bm.support_grants WHERE requested_by_user_id=$1",[otherAdminId]);
  await expect(redeemSupportInvitation(runtime,{sessionId:otherAdminSession,invitationId:expired.id,tokenHash:expiredHash,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"BM409"});
  const after=await inspector.query<{count:string}>("SELECT count(*) FROM bm.support_grants WHERE requested_by_user_id=$1",[otherAdminId]);expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
 });
});
