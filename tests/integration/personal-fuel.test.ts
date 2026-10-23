import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, createTenantFoundation, provisionIdentity, provisionTenantPrimaryOwner,
  addTenantMembership, assignLocation, createScheduleVersion, publishScheduleVersion, revokeShiftAssignment,
  discoverFuel, discoverOwnFuel, mutateFuel, requestSupportGrant, approveOrExtendSupportGrant, withApplicationTransaction } from "@bm/database";
import Ajv2020 from "../../packages/contracts/node_modules/ajv/dist/2020.js";
import addFormats from "../../packages/contracts/node_modules/ajv-formats/dist/index.js";
if (existsSync(".env")) process.loadEnvFile(".env");
const pool=createDatabasePool(process.env.TEST_DATABASE_URL??"");
const inspector=createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??"");
const tenant=randomUUID(),location=randomUUID(),entity=randomUUID();
let owner:string,employee:string,other:string,employeeId:string,membership:string,record:string;
let assignment:string,scheduleVersion:number,grade:string,tank:string,occurred:string,date:string;
const own=(collection:"contributions"|"detail"|"revisions",id?:string)=>({sessionId:employee,collection,...(id?{contributionId:id}:{})});
const ajv=new Ajv2020({strict:true,strictRequired:false,strictTypes:false});addFormats(ajv);
ajv.addSchema(JSON.parse(readFileSync("docs/m0/contracts/schemas.json","utf8")),"https://business-management.local/schemas.json");
const validate=ajv.compile({$ref:"https://business-management.local/schemas.json#/$defs/PersonalFuelContribution"});
const session=async(user:string)=>{const id=randomUUID();await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
 VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,[id,user,randomUUID(),tenant]);return id;};
describe("BM-020 R1 personal Fuel authority and privacy",()=>{
  beforeAll(async()=>{
    await createTenantFoundation(pool,{tenantId:tenant,legalEntityId:entity,locationId:location,tenantName:"Synthetic R1",legalEntityName:"Synthetic R1 entity",
      locationName:"Synthetic R1 station",locationType:"gas_station",timezone:"UTC",currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00",businessDayCutoff:"00:00"});
    const ownerId=await provisionIdentity(pool,{email:`r1-owner-${randomUUID()}@example.test`,name:"Synthetic owner",emailVerified:true});
    await provisionTenantPrimaryOwner(pool,tenant,ownerId);owner=await session(ownerId);
    employeeId=await provisionIdentity(pool,{email:`r1-employee-${randomUUID()}@example.test`,name:"Synthetic employee",emailVerified:true});
    membership=await addTenantMembership(pool,{tenantId:tenant,actorUserId:ownerId,subjectUserId:employeeId,role:"employee",idempotencyKey:randomUUID()});
    const relation=await assignLocation(pool,{tenantId:tenant,actorUserId:ownerId,membershipId:membership,locationId:location,role:"employee",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
    employee=await session(employeeId);
    const otherId=await provisionIdentity(pool,{email:`r1-other-${randomUUID()}@example.test`,name:"Synthetic coworker",emailVerified:true});
    const otherMembership=await addTenantMembership(pool,{tenantId:tenant,actorUserId:ownerId,subjectUserId:otherId,role:"employee",idempotencyKey:randomUUID()});
    await assignLocation(pool,{tenantId:tenant,actorUserId:ownerId,membershipId:otherMembership,locationId:location,role:"employee",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});other=await session(otherId);
    const now=Math.floor(Date.now()/1000)*1000,start=new Date(now-3600000),end=new Date(now+3600000);occurred=new Date(now).toISOString();date=occurred.slice(0,10);
    const draft=await createScheduleVersion(pool,{sessionId:owner,locationId:location,label:"R1 live",idempotencyKey:randomUUID()});
    const published=await publishScheduleVersion(pool,{sessionId:owner,scheduleVersionId:draft.scheduleVersionId,expectedScheduleVersion:draft.version,assignments:[{
      employeeLocationId:relation,localDate:start.toISOString().slice(0,10),localStartAt:start.toISOString().slice(0,19),localEndAt:end.toISOString().slice(0,19),
      resolvedStartAt:start.toISOString(),resolvedEndAt:end.toISOString(),startUtcOffsetSeconds:0,endUtcOffsetSeconds:0,responsibilities:["operations"],overlapApproved:false}],idempotencyKey:randomUUID()});
    assignment=published.assignmentIds[0]??"";scheduleVersion=published.version;
    const configs=await discoverFuel(pool,{sessionId:owner,locationId:location,collection:"configuration"});grade=String(configs.items.find(i=>i.kind==="grade"&&i.label==="Regular")?.id);
    tank=String(configs.items.find(i=>i.kind==="tank"&&i.grade_id===grade)?.id);
    const saved=await mutateFuel(pool,{sessionId:employee,locationId:location,action:"create",idempotencyKey:randomUUID(),payload:{business_date:date,grade_id:grade,tank_id:tank,
      shift_assignment_id:assignment,kind:"delivery",gallons:"10.000001",occurred_at:occurred,notes:"PRIVATE synthetic note",expected_worksheet_version:0}});record=String(saved.id);
  });
  afterAll(async()=>{await Promise.all([pool.end(),inspector.end()]);});
  it("active employee reads their own strict projection",async()=>{
    const detail=await discoverOwnFuel(pool,own("detail",record));expect(validate(detail),ajv.errorsText(validate.errors)).toBe(true);
    expect(detail).toMatchObject({id:record,gallons:"10.000001",capabilities:{can_correct:true,can_view_history:true}});
  });
  it("retains assigned current-day shared View after shift loss and corrects through personal authority",async()=>{
    await revokeShiftAssignment(pool,{sessionId:owner,assignmentId:assignment,expectedAssignmentVersion:1,expectedScheduleVersion:scheduleVersion,reason:"Synthetic assignment ended",idempotencyKey:randomUUID()});
    // BM-025A applies the current amended Operations policy to shared reads.
    // Shift loss still denies creation; it does not revoke location View.
    for(const collection of ["detail","revisions"] as const)expect(await discoverFuel(pool,{sessionId:employee,locationId:location,collection,contributionId:record}))
      .toMatchObject(collection==="detail"?{id:record}:{items:[{id:record,version:1}]});
    await expect(discoverFuel(pool,{sessionId:employee,locationId:location,collection:"worksheets",businessDate:"2020-01-01"})).rejects.toMatchObject({code:"BM404"});
    await expect(discoverFuel(pool,{sessionId:employee,locationId:randomUUID(),collection:"configuration"})).rejects.toMatchObject({code:"BM404"});
    const page=await discoverOwnFuel(pool,own("contributions"));expect(page.items.map(i=>i.id)).toEqual([record]);expect(page.next).toBeNull();
    const detail=await discoverOwnFuel(pool,own("detail",record));expect(detail).toMatchObject({version:1,gallons:"10.000001"});
    const history=await discoverOwnFuel(pool,own("revisions",record));expect(history.items).toHaveLength(1);expect(validate(history.items[0])).toBe(true);
    expect(JSON.stringify(history)).not.toMatch(/PRIVATE|notes|reason|worksheet_id|delivery_total|support_grant|audit|outbox/u);
    const corrected=await mutateFuel(pool,{sessionId:employee,locationId:location,action:"correct",recordId:record,idempotencyKey:randomUUID(),payload:{expected_version:1,gallons:"11",occurred_at:occurred,reason:"PRIVATE correction"}});
    expect(corrected).toMatchObject({version:2,author_id:employeeId,actor_id:employeeId});
    expect((await discoverFuel(pool,{sessionId:employee,locationId:location,collection:"configuration"})).items.length).toBeGreaterThan(0);
    await expect(mutateFuel(pool,{sessionId:employee,locationId:location,action:"create",idempotencyKey:randomUUID(),payload:{business_date:date,grade_id:grade,tank_id:tank,
      shift_assignment_id:assignment,kind:"delivery",gallons:"1",occurred_at:occurred,expected_worksheet_version:2}})).rejects.toMatchObject({code:"BM404"});
  });
  it("coworker discovery is empty and exact UUID, random UUID and revisions are nondisclosing",async()=>{
    const page=await discoverOwnFuel(pool,{sessionId:other,collection:"contributions"});expect(page.items).toEqual([]);expect(page.next).toBeNull();
    for(const id of [record,randomUUID()])for(const collection of ["detail","revisions"] as const)
      await expect(discoverOwnFuel(pool,{sessionId:other,collection,contributionId:id})).rejects.toMatchObject({code:"BM404"});
  });
  it("immutable authorship and revision updates/deletes reject even through maintenance",async()=>{
    await expect(inspector.query("UPDATE bm.fuel_contributions SET original_author_id=$1 WHERE tenant_id=$2 AND id=$3",[randomUUID(),tenant,record])).rejects.toMatchObject({code:"23514"});
    for(const sql of ["UPDATE bm.fuel_revisions SET gallons=999","DELETE FROM bm.fuel_revisions"])
      await expect(inspector.query(sql+" WHERE tenant_id=$1 AND contribution_id=$2",[tenant,record])).rejects.toMatchObject({code:"55000"});
  });
  it("history snapshot retains its original head across correction and cancellation",async()=>{
    const first=await discoverOwnFuel(pool,{...own("revisions",record),limit:1});expect(first.items[0]?.version).toBe(1);expect(first.head_version).toBe(2);
    await mutateFuel(pool,{sessionId:employee,locationId:location,action:"cancel",recordId:record,idempotencyKey:randomUUID(),payload:{expected_version:2,reason:"PRIVATE cancelled"}});
    const next=await discoverOwnFuel(pool,{...own("revisions",record),limit:1,afterId:first.next??"",afterVersion:first.last_version??0,
      asOf:first.as_of,authority:first.authority,headVersion:first.head_version??0});expect(next.items.map(i=>i.version)).toEqual([2]);expect(next.next).toBeNull();
    expect((await discoverOwnFuel(pool,own("detail",record)))).toMatchObject({status:"cancelled",capabilities:{can_correct:false,can_cancel:false}});
    expect((await discoverOwnFuel(pool,own("revisions",record))).items.map(i=>i.version)).toEqual([1,2,3]);
  });
  it("bounded representative traversal has no omissions or duplicates and natural index plans",async()=>{
    const worksheet=(await inspector.query("SELECT worksheet_id FROM bm.fuel_contributions WHERE tenant_id=$1 AND id=$2",[tenant,record])).rows[0]?.worksheet_id;
    // Synthetic volume for planner evidence only; all exercised reads use bm_app.
    await inspector.query(`WITH records AS(INSERT INTO bm.fuel_contributions(tenant_id,location_id,id,worksheet_id,kind,original_author_id,version,status)
      SELECT $1,$2,gen_random_uuid(),$3,'delivery',$4,1,'active' FROM generate_series(1,600) RETURNING *)
      INSERT INTO bm.fuel_revisions(tenant_id,location_id,contribution_id,version,gallons,occurred_at,actor_id,status)
      SELECT tenant_id,location_id,id,1,1,$5::timestamptz,original_author_id,'active' FROM records`,[tenant,location,worksheet,employeeId,occurred]);
    await inspector.query(`INSERT INTO bm.fuel_contributions(tenant_id,location_id,id,worksheet_id,kind,original_author_id,version,status)
      SELECT $1,$2,gen_random_uuid(),$3,'delivery',$4,1,'active' FROM generate_series(1,50000)`,[tenant,location,worksheet,(await inspector.query("SELECT user_id FROM bm_auth.sessions WHERE id=$1",[other])).rows[0]?.user_id]);
    await inspector.query("ANALYZE bm.fuel_contributions; ANALYZE bm.fuel_revisions");
    let page=await discoverOwnFuel(pool,{...own("contributions"),limit:37});const ids:string[]=[];let pages=0;
    while(true){pages++;expect(page.items.length).toBeLessThanOrEqual(37);for(const item of page.items){expect(validate(item)).toBe(true);ids.push(String(item.id));}
      if(page.next===null)break;page=await discoverOwnFuel(pool,{...own("contributions"),limit:37,afterId:page.next,asOf:page.as_of,authority:page.authority});}
    expect(ids).toHaveLength(601);expect(new Set(ids).size).toBe(601);expect(ids).toEqual([...ids].sort());
    const plans:unknown[]=[];for(const after of [null,ids[36]]){
      const plan=(await inspector.query(`EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) SELECT f.id,s.version FROM bm.fuel_contributions f
        CROSS JOIN LATERAL(SELECT r.version FROM bm.fuel_revisions r WHERE r.tenant_id=f.tenant_id AND r.contribution_id=f.id
          AND r.recorded_at<=statement_timestamp() ORDER BY r.version DESC LIMIT 1) s
        WHERE f.tenant_id=$1 AND f.original_author_id=$2 AND ($3::uuid IS NULL OR f.id>$3)
          AND f.first_saved_at<=statement_timestamp()
          AND COALESCE((bm.resolve_personal_operations_authority($1,$2,$4,'employee',f.location_id,'view',ARRAY['operations.*'],clock_timestamp())->>'allowed')::boolean,false)
        ORDER BY f.id LIMIT 38`,[tenant,employeeId,after??null,membership])).rows[0]?.["QUERY PLAN"];
      expect(JSON.stringify(plan)).toContain("fuel_personal_page");plans.push(plan);
    }
    mkdirSync(".local/qa",{recursive:true});writeFileSync(".local/qa/personal-fuel-plans.json",JSON.stringify({rows:50601,owned:601,pages,plans},null,2));
  });
  it("cursor expiry, altered authority and invalid bounds reject",async()=>{
    const page=await discoverOwnFuel(pool,{...own("contributions"),limit:1});
    await expect(discoverOwnFuel(pool,{...own("contributions"),limit:1,afterId:page.next??"",asOf:page.as_of,authority:"forged"})).rejects.toMatchObject({code:"BM409"});
    await expect(discoverOwnFuel(pool,{...own("contributions"),limit:1,afterId:page.next??"",asOf:new Date(Date.now()-16*60000).toISOString(),authority:page.authority})).rejects.toMatchObject({code:"BM422"});
    await expect(discoverOwnFuel(pool,{...own("contributions"),limit:101})).rejects.toMatchObject({code:"BM422"});
  });
  it("cross-tenant reads and forged identity parameters disclose no contribution",async()=>{
    const foreignTenant=randomUUID(),foreignLocation=randomUUID();
    await createTenantFoundation(pool,{tenantId:foreignTenant,legalEntityId:randomUUID(),locationId:foreignLocation,tenantName:"Synthetic foreign R1",
      legalEntityName:"Synthetic foreign entity",locationName:"Synthetic foreign station",locationType:"gas_station",timezone:"UTC",currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00",businessDayCutoff:"00:00"});
    const user=await provisionIdentity(pool,{email:`r1-foreign-${randomUUID()}@example.test`,name:"Synthetic foreign owner",emailVerified:true});
    await provisionTenantPrimaryOwner(pool,foreignTenant,user);const foreignSession=await session(user);
    await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=$2 WHERE id=$1",[foreignSession,foreignTenant]);
    expect((await discoverOwnFuel(pool,{sessionId:foreignSession,collection:"contributions"})).items).toEqual([]);
    for(const collection of ["detail","revisions"] as const)await expect(discoverOwnFuel(pool,{sessionId:foreignSession,collection,contributionId:record})).rejects.toMatchObject({code:"BM404"});
    // There is no signature accepting caller-provided tenant/actor/membership.
    await expect(withApplicationTransaction(pool,client=>client.query("SELECT bm.fuel_personal_discover($1::uuid,$2::uuid,$3::uuid)",[employee,tenant,employeeId]))).rejects.toMatchObject({code:"42883"});
    const client=await pool.connect();try{await client.query("BEGIN");await client.query("SET LOCAL ROLE bm_app");
      await expect(client.query("SELECT * FROM bm.fuel_contributions")).rejects.toMatchObject({code:"42501"});
    }finally{await client.query("ROLLBACK");client.release();}
  });
  it("platform role and READ_ONLY/FULL support do not enter the personal ownership path",async()=>{
    const admin=await provisionIdentity(pool,{email:`r1-admin-${randomUUID()}@example.test`,name:"Synthetic R1 administrator",emailVerified:true});
    await inspector.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)",[admin]);const adminSession=await session(admin);
    await expect(discoverOwnFuel(pool,{sessionId:adminSession,collection:"contributions"})).rejects.toMatchObject({code:"BM404"});
    for(const mode of ["READ_ONLY","FULL"] as const){
      await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=NULL,selected_support_grant_id=NULL WHERE id=$1",[adminSession]);
      const startsAt=new Date(Date.now()-60000).toISOString(),endsAt=new Date(Date.now()+600000).toISOString();
      const requested=await requestSupportGrant(pool,{sessionId:adminSession,administratorId:admin,locationIds:[location],mode,recordTypes:["operations"],
        actions:["view"],fields:["operations.*"],startsAt,endsAt,idempotencyKey:randomUUID()});
      const approved=await approveOrExtendSupportGrant(pool,{sessionId:owner,grantId:requested.id,expectedVersion:requested.version,mode,recordTypes:["operations"],actions:["view"],
        fields:["operations.*"],startsAt,endsAt,idempotencyKey:randomUUID()});
      await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=$2,selected_support_grant_id=$3 WHERE id=$1",[adminSession,tenant,approved.id]);
      for(const collection of ["contributions","detail","revisions"] as const)
        await expect(discoverOwnFuel(pool,{sessionId:adminSession,collection,...(collection==="contributions"?{}:{contributionId:record})})).rejects.toMatchObject({code:"BM404"});
      expect((await discoverFuel(pool,{sessionId:adminSession,supportGrantId:approved.id,locationId:location,collection:"configuration"})).items.length).toBeGreaterThan(0);
      await expect(discoverFuel(pool,{sessionId:adminSession,supportGrantId:approved.id,locationId:randomUUID(),collection:"configuration"})).rejects.toMatchObject({code:"BM404"});
    }
  });
  it("permission loss between pages, revoked membership and expired session fail closed",async()=>{
    const page=await discoverOwnFuel(pool,{...own("contributions"),limit:1});
    await inspector.query("UPDATE bm.permission_grants SET revoked_at=statement_timestamp(),version=version+1 WHERE tenant_id=$1 AND membership_id=$2",[tenant,membership]);
    for(const collection of ["configuration","detail","revisions"] as const)
      await expect(discoverFuel(pool,{sessionId:employee,locationId:location,collection,...(collection==="configuration"?{}:{contributionId:record})})).rejects.toMatchObject({code:"BM404"});
    await expect(discoverOwnFuel(pool,{...own("contributions"),limit:1,afterId:page.next??"",asOf:page.as_of,authority:page.authority})).rejects.toMatchObject({code:"BM409"});
    expect((await discoverOwnFuel(pool,own("contributions"))).items).toEqual([]);
    await expect(discoverOwnFuel(pool,own("detail",record))).rejects.toMatchObject({code:"BM404"});
    await inspector.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=statement_timestamp(),version=version+1 WHERE tenant_id=$1 AND id=$2",[tenant,membership]);
    await expect(discoverOwnFuel(pool,own("contributions"))).rejects.toMatchObject({code:"BM404"});
    await inspector.query("UPDATE bm_auth.sessions SET expires_at=statement_timestamp()-interval '1 second' WHERE id=$1",[other]);
    await expect(discoverOwnFuel(pool,{sessionId:other,collection:"contributions"})).rejects.toMatchObject({code:"BM404"});
  });
});
