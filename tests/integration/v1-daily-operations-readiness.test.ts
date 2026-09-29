import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll,beforeAll,describe,expect,it } from "vitest";
import {
  addTenantMembership,assignLocation,changeLocationAssignment,createDatabasePool,
  createLegalEntity,createLocation,createTenantFoundation,delegatePermission,listLegalEntities,
  mutateSalesCategory,provisionIdentity,provisionTenantPrimaryOwner,resolvePolicyContext,revokePermission
} from "../../packages/database/src/index.js";

if(existsSync(".env"))process.loadEnvFile(".env");
const runtimeUrl=process.env.TEST_DATABASE_URL,migrationUrl=process.env.TEST_MIGRATION_DATABASE_URL;
if(!runtimeUrl||!migrationUrl)throw new Error("V1 daily-operations tests require test database URLs.");
const runtime=createDatabasePool(runtimeUrl),inspector=createDatabasePool(migrationUrl);
let tenantId:string,locationId:string,ownerId:string,ownerSession:string;
let employeeId:string,employeeMembershipId:string,employeeAssignmentId:string,managerSession:string;

async function session(userId:string,selectedTenantId:string){
  const id=randomUUID();
  await inspector.query(`INSERT INTO bm_auth.sessions
    (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES
    ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id,userId,randomUUID().replaceAll("-","")+randomUUID().replaceAll("-",""),selectedTenantId]);
  return id;
}

beforeAll(async()=>{
  tenantId=randomUUID();locationId=randomUUID();const legalEntityId=randomUUID();
  await createTenantFoundation(runtime,{tenantId,legalEntityId,locationId,
    tenantName:"Daily operations readiness tenant",legalEntityName:"Original entity",locationName:"Original location",
    locationType:"gas_station",timezone:"America/New_York",currency:"USD",currencyPrecision:2,
    pncWindowCutoff:"22:00:00",businessDayCutoff:"00:00:00"});
  ownerId=await provisionIdentity(runtime,{email:`owner-${randomUUID()}@example.test`,name:"Owner",emailVerified:true});
  await provisionTenantPrimaryOwner(runtime,tenantId,ownerId);ownerSession=await session(ownerId,tenantId);
  employeeId=await provisionIdentity(runtime,{email:`employee-${randomUUID()}@example.test`,name:"Employee",emailVerified:true});
  employeeMembershipId=await addTenantMembership(runtime,{tenantId,actorUserId:ownerId,subjectUserId:employeeId,role:"employee",idempotencyKey:randomUUID()});
  employeeAssignmentId=await assignLocation(runtime,{tenantId,actorUserId:ownerId,membershipId:employeeMembershipId,
    locationId,role:"employee",activeFrom:"2026-01-01",idempotencyKey:randomUUID()});
  const managerId=await provisionIdentity(runtime,{email:`manager-${randomUUID()}@example.test`,name:"Manager",emailVerified:true});
  await addTenantMembership(runtime,{tenantId,actorUserId:ownerId,subjectUserId:managerId,role:"manager",idempotencyKey:randomUUID()});
  managerSession=await session(managerId,tenantId);
});
afterAll(async()=>{await Promise.all([runtime.end(),inspector.end()]);});

describe("V1 owner business and location setup",()=>{
  it("creates replay-safe tenant-scoped entities and locations with PNC and category policy",async()=>{
    const entityKey=randomUUID();
    const entity=await createLegalEntity(runtime,{sessionId:ownerSession,name:"Second entity",idempotencyKey:entityKey});
    expect((await createLegalEntity(runtime,{sessionId:ownerSession,name:"Second entity",idempotencyKey:entityKey})).id).toBe(entity.id);
    expect((await listLegalEntities(runtime,{sessionId:ownerSession})).items).toContainEqual(entity);
    await mutateSalesCategory(runtime,{sessionId:ownerSession,locationId,action:"create",label:"Fuel",idempotencyKey:randomUUID()});
    const input={sessionId:ownerSession,legalEntityId:entity.id,name:"Second store",type:"gas_station" as const,
      timezone:"America/New_York",businessDayCutoff:"04:00",currency:"USD",
      pncReportingPolicy:{cutoffLocalTime:"22:00",toleranceMinorUnits:"0" as const,effectiveFrom:"2026-09-29"},
      idempotencyKey:randomUUID()};
    const location=await createLocation(runtime,input);
    expect(await createLocation(runtime,input)).toEqual(location);
    expect(location).toMatchObject({legal_entity_id:entity.id,name:"Second store",business_day_cutoff:"04:00",currency:"USD",
      pnc_reporting_policy:{cutoff_local_time:"22:00",tolerance_minor_units:"0",effective_from:"2026-09-29"}});
    const persisted=await inspector.query(`SELECT
      (SELECT count(*)::int FROM bm.location_lifecycle_facts WHERE tenant_id=$1 AND location_id=$2 AND state='active') AS lifecycle,
      (SELECT count(*)::int FROM bm.location_pnc_reporting_policies WHERE tenant_id=$1 AND location_id=$2 AND tolerance_minor_units=0) AS pnc,
      (SELECT count(*)::int FROM bm.sales_category_location_availability WHERE tenant_id=$1 AND location_id=$2 AND available) AS categories,
      (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1 AND record_id=$2 AND action='location.created') AS audits,
      (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='location.created.v1') AS outbox`,
      [tenantId,location.id]);
    expect(persisted.rows[0]).toEqual({lifecycle:1,pnc:1,categories:1,audits:1,outbox:1});
  });
  it("denies owner configuration capabilities to a manager session",async()=>{
    await expect(listLegalEntities(runtime,{sessionId:managerSession})).rejects.toMatchObject({code:"BM403"});
  });
});

describe("V1 default employee operations authority",()=>{
  it("grants view/create/edit without cancel for the assigned location",async()=>{
    const policy=await resolvePolicyContext(runtime,employeeId,{selectedTenantId:tenantId});
    const grant=policy.grants.find(item=>item.feature==="operations"&&item.locationId===locationId);
    expect(grant).toMatchObject({actions:["view","create","edit"],fields:["operations.*"],canDelegate:false});
    expect(grant?.actions).not.toContain("cancel");
    expect(policy.grants.find(item=>item.feature==="schedules"&&item.locationId===locationId))
      .toMatchObject({actions:["view","create","edit","cancel"],fields:["operations.*"],canDelegate:false});
  });
  it("preserves an owner's revocation when an assignment is reactivated",async()=>{
    const granted=await inspector.query<{id:string;version:number}>(`SELECT id,version FROM bm.permission_grants
      WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3 AND feature='operations' AND revoked_at IS NULL`,
      [tenantId,employeeMembershipId,locationId]);
    const defaultGrant=granted.rows[0];if(defaultGrant===undefined)throw new Error("Expected default operations grant");
    await revokePermission(runtime,{tenantId,actorUserId:ownerId,grantId:defaultGrant.id,
      expectedVersion:defaultGrant.version,idempotencyKey:randomUUID()});
    await changeLocationAssignment(runtime,{tenantId,actorUserId:ownerId,assignmentId:employeeAssignmentId,
      role:"employee",status:"inactive",activeFrom:"2026-01-01",expectedVersion:1,idempotencyKey:randomUUID()});
    await changeLocationAssignment(runtime,{tenantId,actorUserId:ownerId,assignmentId:employeeAssignmentId,
      role:"employee",status:"active",activeFrom:"2026-01-01",expectedVersion:2,idempotencyKey:randomUUID()});
    const rows=await inspector.query<{revoked_at:Date|null}>(`SELECT revoked_at FROM bm.permission_grants
      WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3 AND feature='operations'`,
      [tenantId,employeeMembershipId,locationId]);
    expect(rows.rows).toHaveLength(1);expect(rows.rows[0]?.revoked_at).not.toBeNull();
    expect((await resolvePolicyContext(runtime,employeeId,{selectedTenantId:tenantId})).grants
      .some(item=>item.feature==="operations"&&item.locationId===locationId)).toBe(false);
  });
  it("replaces the assignment default with an explicit owner restriction",async()=>{
    const restrictedId=await provisionIdentity(runtime,{email:`restricted-${randomUUID()}@example.test`,name:"Restricted employee",emailVerified:true});
    const membershipId=await addTenantMembership(runtime,{tenantId,actorUserId:ownerId,subjectUserId:restrictedId,
      role:"employee",idempotencyKey:randomUUID()});
    await assignLocation(runtime,{tenantId,actorUserId:ownerId,membershipId,locationId,role:"employee",
      activeFrom:"2026-01-01",idempotencyKey:randomUUID()});
    await delegatePermission(runtime,{tenantId,actorUserId:ownerId,subjectMembershipId:membershipId,
      grant:{locationId,feature:"operations",actions:["view"],fields:["operations.*"],canDelegate:false},
      idempotencyKey:randomUUID()});
    const grants=(await resolvePolicyContext(runtime,restrictedId,{selectedTenantId:tenantId})).grants
      .filter(item=>item.feature==="operations"&&item.locationId===locationId);
    expect(grants).toHaveLength(1);expect(grants[0]?.actions).toEqual(["view"]);
    expect((await inspector.query<{assignment_default:boolean;revoked_at:Date|null}>(`SELECT assignment_default,revoked_at
      FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3 AND feature='operations'
      ORDER BY assignment_default DESC`,[tenantId,membershipId,locationId])).rows)
      .toEqual([{assignment_default:true,revoked_at:expect.any(Date)},{assignment_default:false,revoked_at:null}]);
  });
  it("creates and replaces assignment defaults independently for schedules and operations",async()=>{
    const schedulesRestrictedId=await provisionIdentity(runtime,{email:`schedule-restricted-${randomUUID()}@example.test`,name:"Schedule restricted",emailVerified:true});
    const schedulesRestrictedMembership=await addTenantMembership(runtime,{tenantId,actorUserId:ownerId,
      subjectUserId:schedulesRestrictedId,role:"employee",idempotencyKey:randomUUID()});
    await inspector.query(`INSERT INTO bm.permission_grants
      (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,granted_by_membership_id,grant_source)
      VALUES($1,$2,$3,$4,'schedules',ARRAY['view']::text[],ARRAY['operations.*']::text[],false,
        (SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$5),'owner_delegation')`,
      [tenantId,randomUUID(),schedulesRestrictedMembership,locationId,ownerId]);
    await assignLocation(runtime,{tenantId,actorUserId:ownerId,membershipId:schedulesRestrictedMembership,
      locationId,role:"employee",activeFrom:"2026-01-01",idempotencyKey:randomUUID()});
    const restrictedPolicy=await resolvePolicyContext(runtime,schedulesRestrictedId,{selectedTenantId:tenantId});
    expect(restrictedPolicy.grants.find(item=>item.feature==="operations"&&item.locationId===locationId)?.actions)
      .toEqual(["view","create","edit"]);
    expect(restrictedPolicy.grants.find(item=>item.feature==="schedules"&&item.locationId===locationId)?.actions)
      .toEqual(["view"]);

    const operationsRestrictedId=await provisionIdentity(runtime,{email:`operations-restricted-${randomUUID()}@example.test`,name:"Operations restricted",emailVerified:true});
    const operationsRestrictedMembership=await addTenantMembership(runtime,{tenantId,actorUserId:ownerId,
      subjectUserId:operationsRestrictedId,role:"employee",idempotencyKey:randomUUID()});
    await inspector.query(`INSERT INTO bm.permission_grants
      (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,granted_by_membership_id,grant_source)
      VALUES($1,$2,$3,$4,'operations',ARRAY['view']::text[],ARRAY['operations.*']::text[],false,
        (SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$5),'owner_delegation')`,
      [tenantId,randomUUID(),operationsRestrictedMembership,locationId,ownerId]);
    await assignLocation(runtime,{tenantId,actorUserId:ownerId,membershipId:operationsRestrictedMembership,
      locationId,role:"employee",activeFrom:"2026-01-01",idempotencyKey:randomUUID()});
    const operationsRestrictedPolicy=await resolvePolicyContext(runtime,operationsRestrictedId,{selectedTenantId:tenantId});
    expect(operationsRestrictedPolicy.grants.find(item=>item.feature==="operations"&&item.locationId===locationId)?.actions)
      .toEqual(["view"]);
    expect(operationsRestrictedPolicy.grants.find(item=>item.feature==="schedules"&&item.locationId===locationId)?.actions)
      .toEqual(["view","create","edit","cancel"]);
  });
  it("preserves revoked schedules on reactivation and replaces only the selected generated default",async()=>{
    const userId=await provisionIdentity(runtime,{email:`schedule-reactivation-${randomUUID()}@example.test`,name:"Schedule reactivation",emailVerified:true});
    const membershipId=await addTenantMembership(runtime,{tenantId,actorUserId:ownerId,subjectUserId:userId,
      role:"employee",idempotencyKey:randomUUID()});
    const assignmentId=await assignLocation(runtime,{tenantId,actorUserId:ownerId,membershipId,locationId,
      role:"employee",activeFrom:"2026-01-01",idempotencyKey:randomUUID()});
    const scheduleDefault=(await inspector.query<{id:string;version:number}>(`SELECT id,version FROM bm.permission_grants
      WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3 AND feature='schedules'
        AND assignment_default AND revoked_at IS NULL`,[tenantId,membershipId,locationId])).rows[0];
    if(scheduleDefault===undefined)throw new Error("Expected schedules assignment default");
    await revokePermission(runtime,{tenantId,actorUserId:ownerId,grantId:scheduleDefault.id,
      expectedVersion:scheduleDefault.version,idempotencyKey:randomUUID()});
    await changeLocationAssignment(runtime,{tenantId,actorUserId:ownerId,assignmentId,role:"employee",
      status:"inactive",activeFrom:"2026-01-01",expectedVersion:1,idempotencyKey:randomUUID()});
    await changeLocationAssignment(runtime,{tenantId,actorUserId:ownerId,assignmentId,role:"employee",
      status:"active",activeFrom:"2026-01-01",expectedVersion:2,idempotencyKey:randomUUID()});
    expect((await resolvePolicyContext(runtime,userId,{selectedTenantId:tenantId})).grants
      .some(item=>item.feature==="schedules"&&item.locationId===locationId)).toBe(false);

    const replacementId=await provisionIdentity(runtime,{email:`schedule-replacement-${randomUUID()}@example.test`,name:"Schedule replacement",emailVerified:true});
    const replacementMembership=await addTenantMembership(runtime,{tenantId,actorUserId:ownerId,subjectUserId:replacementId,
      role:"employee",idempotencyKey:randomUUID()});
    await assignLocation(runtime,{tenantId,actorUserId:ownerId,membershipId:replacementMembership,locationId,
      role:"employee",activeFrom:"2026-01-01",idempotencyKey:randomUUID()});
    await delegatePermission(runtime,{tenantId,actorUserId:ownerId,subjectMembershipId:replacementMembership,
      grant:{locationId,feature:"schedules",actions:["view"],fields:["operations.*"],canDelegate:false},
      idempotencyKey:randomUUID()});
    const rows=(await inspector.query<{feature:string;assignment_default:boolean;revoked_at:Date|null;actions:string[]}>(
      `SELECT feature,assignment_default,revoked_at,actions FROM bm.permission_grants
        WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3 ORDER BY feature,assignment_default DESC`,
      [tenantId,replacementMembership,locationId])).rows;
    expect(rows.filter(row=>row.feature==="operations"&&row.revoked_at===null)).toEqual([
      {feature:"operations",assignment_default:true,revoked_at:null,actions:["view","create","edit"]}
    ]);
    expect(rows.filter(row=>row.feature==="schedules")).toEqual([
      {feature:"schedules",assignment_default:true,revoked_at:expect.any(Date),actions:["view","create","edit","cancel"]},
      {feature:"schedules",assignment_default:false,revoked_at:null,actions:["view"]}
    ]);
  });
});
