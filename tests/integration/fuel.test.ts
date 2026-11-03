import {writeTestEvidence} from '../support/test-evidence.js';
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTenantFoundation, provisionIdentity, provisionTenantPrimaryOwner,
  discoverFuel, mutateFuel, getFuelWorksheet, configureFuel,requestSupportGrant,approveOrExtendSupportGrant,revokeSupportGrant,
  addTenantMembership,assignLocation,delegatePermission } from "@bm/database";
import Ajv2020 from "../../packages/contracts/node_modules/ajv/dist/2020.js";
import addFormats from "../../packages/contracts/node_modules/ajv-formats/dist/index.js";
import { createOwnedDatabasePool, endOwnedDatabasePool } from "../support/owned-database-pool";
if (existsSync(".env")) process.loadEnvFile(".env");
const pool=createOwnedDatabasePool(process.env.TEST_DATABASE_URL??"");
const inspector=createOwnedDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??"");
const tenantId=randomUUID(), locationId=randomUUID(), legalEntityId=randomUUID();
let sessionId:string, gradeId:string,tankId:string;
const base=()=>({sessionId,locationId});
const ajv=new Ajv2020({strict:true,strictRequired:false,strictTypes:false});addFormats(ajv);
const schema=JSON.parse((await import("node:fs")).readFileSync("docs/m0/contracts/schemas.json","utf8")) as object;
ajv.addSchema(schema,"https://business-management.local/schemas.json");
const valid=(name:string,value:unknown)=>{
  const validate=ajv.compile({$ref:`https://business-management.local/schemas.json#/$defs/${name}`});
  expect(validate(value),ajv.errorsText(validate.errors)).toBe(true);
};
const scope=()=>({...base(),businessDate:"2026-10-12",gradeId,tankId});
const create=(kind:string,gallons:string,version:number,key=randomUUID())=>mutateFuel(pool,{...base(),action:"create",idempotencyKey:key,
  payload:{business_date:"2026-10-12",grade_id:gradeId,tank_id:tankId,shift_assignment_id:null,kind,gallons,
    occurred_at:"2026-10-12T12:00:00Z",expected_worksheet_version:version}});
describe("BM-020 PostgreSQL Fuel foundation",()=>{
  beforeAll(async()=>{
    await createTenantFoundation(pool,{tenantId,legalEntityId,locationId,tenantName:"Synthetic BM-020",legalEntityName:"Synthetic Fuel entity",
      locationName:"Synthetic Fuel station",locationType:"gas_station",timezone:"America/New_York",currency:"USD",currencyPrecision:2,
      pncWindowCutoff:"22:00",businessDayCutoff:"04:00"});
    const userId=await provisionIdentity(pool,{email:`fuel-${randomUUID()}@example.test`,name:"Synthetic Fuel owner",emailVerified:true});
    await provisionTenantPrimaryOwner(pool,tenantId,userId);
    sessionId=randomUUID();
    await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
      VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,[sessionId,userId,randomUUID(),tenantId]);
    const configs=await discoverFuel(pool,{...base(),collection:"configuration"});
    const grade=configs.items.find(i=>i.kind==="grade"&&i.label==="Regular");
    gradeId=String(grade?.id); tankId=String(configs.items.find(i=>i.kind==="tank"&&i.grade_id===gradeId)?.id);
  });
  afterAll(async()=>{
    const results=await Promise.allSettled([endOwnedDatabasePool(pool),endOwnedDatabasePool(inspector)]);
    const errors=results.filter(result=>result.status==="rejected").map(result=>result.reason);
    if(errors.length)throw new AggregateError(errors,"Fuel pool cleanup failed");
  });
  it("provides stable default grades and tanks",async()=>{
    const config=await discoverFuel(pool,{...base(),collection:"configuration"});
    expect(config.items.filter(i=>i.kind==="grade").map(i=>i.label).sort()).toEqual(["Premium","Regular"]);
  });
  it("computes the oracle, preserves missing closing and invalidates coverage",async()=>{
    await create("opening","8500",0);
    const d1=await create("delivery","3000",1),d2=await create("delivery","2000",2);
    await create("sold","4200",3);
    expect((await getFuelWorksheet(pool,scope()))?.status).toBe("incomplete");
    await mutateFuel(pool,{...base(),action:"confirm",idempotencyKey:randomUUID(),payload:{business_date:"2026-10-12",grade_id:gradeId,
      tank_id:tankId,shift_assignment_id:null,expected_version:4,mode:"complete_list",confirmed_delivery_ids:[d1.id,d2.id]}});
    const missing=await getFuelWorksheet(pool,scope());
    expect(missing?.expected_closing).toBe("9300");expect(missing?.over_short).toBeNull();
    await create("closing","9250",5);
    const complete=await getFuelWorksheet(pool,scope());
    expect(complete?.over_short).toBe("-50");expect(complete?.status).toBe("complete");
    valid("FuelWorksheet",complete);
    await mutateFuel(pool,{...base(),action:"correct",recordId:String(d1.id),idempotencyKey:randomUUID(),
      payload:{expected_version:1,gallons:"3001",occurred_at:"2026-10-12T12:00:00Z",reason:"Synthetic correction"}});
    const stale=await getFuelWorksheet(pool,scope());
    expect((stale?.delivery_coverage as {state:string}).state).toBe("stale");expect(stale?.over_short).toBeNull();
  });
  it("rechecks idempotency and rejects changed canonical payload",async()=>{
    const worksheet=await getFuelWorksheet(pool,scope());const version=Number(worksheet?.version);const key=randomUUID();
    const first=await create("delivery","1.000000",version,key);
    valid("FuelMutation",first);
    expect(await create("delivery","1",version,key)).toEqual(first);
    await expect(create("delivery","2",version,key)).rejects.toMatchObject({code:"BM409"});
  });
  it("has one concurrent winner and no losing command residue",async()=>{
    const version=Number((await getFuelWorksheet(pool,scope()))?.version);
    const effects=async()=> (await inspector.query<{revisions:string;audits:string;outbox:string}>(`SELECT
      (SELECT count(*)::text FROM bm.fuel_revisions WHERE tenant_id=$1) AS revisions,
      (SELECT count(*)::text FROM bm.audit_events WHERE tenant_id=$1 AND record_type='fuel') AS audits,
      (SELECT count(*)::text FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_type='fuel') AS outbox`,[tenantId])).rows[0];
    const before=await effects();
    const keys=[randomUUID(),randomUUID()];
    const results=await Promise.allSettled(keys.map(key=>create("delivery","1",version,key)));
    expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    expect(results.filter(r=>r.status==="rejected")).toHaveLength(1);
    const count=await inspector.query("SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1 AND idempotency_key=ANY($2::text[])",[tenantId,keys]);
    expect(count.rows[0]?.count).toBe("1");
    const after=await effects();
    for(const field of ["revisions","audits","outbox"] as const)expect(BigInt(after?.[field]??"0")-BigInt(before?.[field]??"0")).toBe(1n);
    expect((await getFuelWorksheet(pool,scope()))?.version).toBe(version+1);
  });
  it("keeps immutable bounded revisions and does not project private notes",async()=>{
    const w=await getFuelWorksheet(pool,scope());const page=await discoverFuel(pool,{...base(),collection:"contributions",worksheetId:String(w?.id),limit:2});
    expect(page.items).toHaveLength(2);expect(page.next).not.toBeNull();expect(page.items.every(i=>!("notes" in i)&&!("reason" in i))).toBe(true);
    const later=await discoverFuel(pool,{...base(),collection:"contributions",worksheetId:String(w?.id),limit:2,afterId:page.next??"",
      asOf:page.as_of,authority:page.authority});
    expect(later.items.some(i=>page.items.some(j=>i.id===j.id))).toBe(false);
  });
  it("retains historical IDs after extra configuration",async()=>{
    await configureFuel(pool,{...base(),kind:"grade",label:"Diesel",active:true,expectedVersion:0,idempotencyKey:randomUUID()});
    expect((await getFuelWorksheet(pool,scope()))?.grade_id).toBe(gradeId);
  });
  it("fails closed for inactive configuration and retains historical correction identity",async()=>{
    const grade=await configureFuel(pool,{...base(),kind:"grade",label:"Dormant synthetic grade",active:false,expectedVersion:0,idempotencyKey:randomUUID()});
    const tank=await configureFuel(pool,{...base(),kind:"tank",gradeId:String(grade.id),label:"Dormant grade tank",active:true,expectedVersion:0,idempotencyKey:randomUUID()});
    const payload={business_date:"2026-10-12",grade_id:grade.id,tank_id:tank.id,shift_assignment_id:null,kind:"opening",gallons:"0",occurred_at:"2026-10-12T12:00:00Z",expected_worksheet_version:0};
    await expect(mutateFuel(pool,{...base(),action:"create",payload,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"BM422"});
    await configureFuel(pool,{...base(),kind:"grade",recordId:String(grade.id),label:"Dormant synthetic grade",active:true,expectedVersion:1,idempotencyKey:randomUUID()});
    const contribution=await mutateFuel(pool,{...base(),action:"create",payload,idempotencyKey:randomUUID()});
    await configureFuel(pool,{...base(),kind:"grade",recordId:String(grade.id),label:"Retired synthetic grade",active:false,expectedVersion:2,idempotencyKey:randomUUID()});
    const corrected=await mutateFuel(pool,{...base(),action:"correct",recordId:String(contribution.id),payload:{expected_version:1,gallons:"1",occurred_at:payload.occurred_at,reason:"Synthetic historical correction"},idempotencyKey:randomUUID()});
    expect(corrected.grade_id).toBe(grade.id);expect(corrected.tank_id).toBe(tank.id);expect(corrected.author_id).toBe(contribution.author_id);
    expect((await getFuelWorksheet(pool,{...base(),businessDate:payload.business_date,gradeId:String(grade.id),tankId:String(tank.id)}))?.opening).toBe("1");
  });
  it("distinguishes explicit zero, confirmed no-deliveries, cancellation and exact large values",async()=>{
    const config=await discoverFuel(pool,{...base(),collection:"configuration"});
    const premium=String(config.items.find(i=>i.kind==="grade"&&i.label==="Premium")?.id);
    const tank=String(config.items.find(i=>i.kind==="tank"&&i.grade_id===premium)?.id);
    for(const [expected,[kind,gallons]] of [["opening","0"],["sold","0"],["closing","0"]].entries())await mutateFuel(pool,{...base(),action:"create",idempotencyKey:randomUUID(),payload:{
      business_date:"2026-10-12",grade_id:premium,tank_id:tank,shift_assignment_id:null,kind,gallons,occurred_at:"2026-10-12T12:00:00Z",expected_worksheet_version:expected}});
    await mutateFuel(pool,{...base(),action:"confirm",idempotencyKey:randomUUID(),payload:{business_date:"2026-10-12",grade_id:premium,tank_id:tank,shift_assignment_id:null,
      expected_version:3,mode:"no_deliveries",confirmed_delivery_ids:[]}});
    const zero=await getFuelWorksheet(pool,{...base(),businessDate:"2026-10-12",gradeId:premium,tankId:tank});
    expect(zero).toMatchObject({opening:"0",delivery_total:"0",sold:"0",measured_closing:"0",expected_closing:"0",over_short:"0",status:"complete"});
    const big=await mutateFuel(pool,{...base(),action:"create",idempotencyKey:randomUUID(),payload:{business_date:"2026-10-12",grade_id:premium,tank_id:tank,shift_assignment_id:null,
      kind:"delivery",gallons:"9007199254740993.000001",occurred_at:"2026-10-12T12:00:00Z",expected_worksheet_version:4}});
    expect(big.gallons).toBe("9007199254740993.000001");
    await mutateFuel(pool,{...base(),action:"cancel",recordId:String(big.id),idempotencyKey:randomUUID(),payload:{expected_version:1,reason:"Synthetic cancellation"}});
    const history=await discoverFuel(pool,{...base(),collection:"revisions",contributionId:String(big.id)});
    expect(history.items.map(i=>i.status)).toEqual(["active","cancelled"]);
    expect(history.items.map(i=>i.author_id)).toEqual([big.author_id,big.author_id]);
  });
  it("platform role grants no data; READ_ONLY/FULL stay scoped and revoked replay denies",async()=>{
    const adminId=await provisionIdentity(pool,{email:`fuel-admin-${randomUUID()}@example.test`,name:"Synthetic platform admin",emailVerified:true});
    await inspector.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)",[adminId]);
    const adminSession=randomUUID();
    await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at) VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp())`,[adminSession,adminId,randomUUID()]);
    await expect(discoverFuel(pool,{sessionId:adminSession,locationId,collection:"configuration"})).rejects.toMatchObject({code:"BM404"});
    for(const mode of ["READ_ONLY","FULL"] as const){
      await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=NULL,selected_support_grant_id=NULL WHERE id=$1",[adminSession]);
      const startsAt=new Date(Date.now()-60000).toISOString(),endsAt=new Date(Date.now()+600000).toISOString();
      const actions=mode==="FULL"?["view","create","edit"] as const:["view"] as const;
      const requested=await requestSupportGrant(pool,{sessionId:adminSession,administratorId:adminId,locationIds:[locationId],mode,recordTypes:["operations"],
        actions,fields:["operations.*"],startsAt,endsAt,idempotencyKey:randomUUID()});
      const approved=await approveOrExtendSupportGrant(pool,{sessionId,grantId:requested.id,expectedVersion:requested.version,mode,recordTypes:["operations"],actions,
        fields:["operations.*"],startsAt,endsAt,idempotencyKey:randomUUID()});
      await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=$2,selected_support_grant_id=$3 WHERE id=$1",[adminSession,tenantId,approved.id]);
      const support={sessionId:adminSession,supportGrantId:approved.id,locationId};
      expect((await discoverFuel(pool,{...support,collection:"configuration"})).items.length).toBeGreaterThan(0);
      await expect(discoverFuel(pool,{...support,locationId:randomUUID(),collection:"configuration"})).rejects.toMatchObject({code:"BM404"});
      const payload={business_date:"2026-10-12",grade_id:gradeId,tank_id:tankId,shift_assignment_id:null,kind:"delivery",gallons:"1",occurred_at:"2026-10-12T12:00:00Z",
        expected_worksheet_version:Number((await getFuelWorksheet(pool,scope()))?.version)};
      const key=randomUUID();const command={...support,action:"create" as const,idempotencyKey:key,payload};
      if(mode==="READ_ONLY")await expect(mutateFuel(pool,command)).rejects.toMatchObject({code:"BM404"});
      else {
        const created=await mutateFuel(pool,command);expect(created.author_id).toBe(adminId);
        await inspector.query("UPDATE bm.fuel_contributions SET first_saved_at=statement_timestamp()-interval '36 hours' WHERE tenant_id=$1 AND id=$2",[tenantId,created.id]);
        expect((await mutateFuel(pool,{...support,action:"correct",recordId:String(created.id),idempotencyKey:randomUUID(),payload:{expected_version:1,gallons:"2",occurred_at:payload.occurred_at,
          reason:"Synthetic scoped FULL late correction"}})).actor_id).toBe(adminId);
      }
      await revokeSupportGrant(pool,{sessionId,grantId:approved.id,expectedVersion:approved.version,idempotencyKey:randomUUID()});
      await expect(discoverFuel(pool,{...support,collection:"configuration"})).rejects.toMatchObject({code:"BM404"});
      if(mode==="FULL")await expect(mutateFuel(pool,command)).rejects.toMatchObject({code:"BM404"});
    }
    await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=NULL,selected_support_grant_id=NULL WHERE id=$1",[adminSession]);
    const startsAt=new Date(Date.now()-60000).toISOString(),endsAt=new Date(Date.now()+2000).toISOString();
    const requested=await requestSupportGrant(pool,{sessionId:adminSession,administratorId:adminId,locationIds:[locationId],mode:"READ_ONLY",recordTypes:["operations"],
      actions:["view"],fields:["operations.*"],startsAt,endsAt,idempotencyKey:randomUUID()});
    const approved=await approveOrExtendSupportGrant(pool,{sessionId,grantId:requested.id,expectedVersion:requested.version,mode:"READ_ONLY",recordTypes:["operations"],actions:["view"],
      fields:["operations.*"],startsAt,endsAt,idempotencyKey:randomUUID()});
    await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=$2,selected_support_grant_id=$3 WHERE id=$1",[adminSession,tenantId,approved.id]);
    const expired={sessionId:adminSession,supportGrantId:approved.id,locationId,collection:"configuration" as const};
    expect((await discoverFuel(pool,expired)).items.length).toBeGreaterThan(0);
    await inspector.query("SELECT pg_sleep(2.1)");
    await expect(discoverFuel(pool,expired)).rejects.toMatchObject({code:"BM404"});
  });
  it("denies direct authoritative table writes",async()=>{
    const client=await pool.connect();
    try {await client.query("BEGIN");await client.query("SET LOCAL ROLE bm_app");
      await expect(client.query("UPDATE bm.fuel_worksheets SET version=100")).rejects.toMatchObject({code:"42501"});
    } finally{await client.query("ROLLBACK");client.release();}
  });
  it("binds continuations to authority, worksheet state and fifteen-minute expiry",async()=>{
    const w=await getFuelWorksheet(pool,scope());const input={...base(),collection:"contributions" as const,worksheetId:String(w?.id),limit:1};
    const page=await discoverFuel(pool,input);
    await expect(discoverFuel(pool,{...input,afterId:page.next??"",asOf:page.as_of,authority:"forged"})).rejects.toMatchObject({code:"BM409"});
    await expect(discoverFuel(pool,{...input,afterId:page.next??"",asOf:new Date(Date.now()-16*60000).toISOString(),authority:page.authority})).rejects.toMatchObject({code:"BM422"});
    await expect(discoverFuel(pool,{...input,limit:101})).rejects.toMatchObject({code:"BM422"});
    valid("FuelContribution",page.items[0]);
    const detail=await discoverFuel(pool,{...base(),collection:"detail",contributionId:String(page.items[0]?.id)});
    valid("FuelContributionDetail",detail);
  });
  it("uses the original 36-hour deadline for management and preserves owner late corrections",async()=>{
    const ownerId=String((await inspector.query("SELECT user_id FROM bm_auth.sessions WHERE id=$1",[sessionId])).rows[0]?.user_id);
    const managerId=await provisionIdentity(pool,{email:`fuel-deadline-${randomUUID()}@example.test`,name:"Synthetic deadline manager",emailVerified:true});
    const membership=await addTenantMembership(pool,{tenantId,actorUserId:ownerId,subjectUserId:managerId,role:"manager",idempotencyKey:randomUUID()});
    await assignLocation(pool,{tenantId,actorUserId:ownerId,membershipId:membership,locationId,role:"manager",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
    await delegatePermission(pool,{tenantId,actorUserId:ownerId,subjectMembershipId:membership,grant:{locationId,feature:"operations",actions:["view","edit"],fields:["operations.*"],canDelegate:false},idempotencyKey:randomUUID()});
    const managerSession=randomUUID();await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
      VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,[managerSession,managerId,randomUUID(),tenantId]);
    const row=await create("delivery","1",Number((await getFuelWorksheet(pool,scope()))?.version));
    await inspector.query("UPDATE bm.fuel_contributions SET first_saved_at=statement_timestamp()-interval '35 hours 59 minutes' WHERE tenant_id=$1 AND id=$2",[tenantId,row.id]);
    const command={sessionId:managerSession,locationId,action:"correct" as const,recordId:String(row.id),idempotencyKey:randomUUID(),
      payload:{expected_version:1,gallons:"2",occurred_at:"2026-10-12T12:00:00Z",reason:"Synthetic before-deadline correction"}};
    const corrected=await mutateFuel(pool,command);expect(corrected.version).toBe(2);expect(corrected.author_id).toBe(ownerId);expect(corrected.actor_id).toBe(managerId);
    await inspector.query("UPDATE bm.fuel_contributions SET first_saved_at=statement_timestamp()-interval '36 hours' WHERE tenant_id=$1 AND id=$2",[tenantId,row.id]);
    await expect(mutateFuel(pool,{...command,idempotencyKey:randomUUID(),payload:{...command.payload,expected_version:2}})).rejects.toMatchObject({code:"BM404"});
    const partnerId=await provisionIdentity(pool,{email:`fuel-late-partner-${randomUUID()}@example.test`,name:"Synthetic delegated partner",emailVerified:true});
    const partnerMembership=await addTenantMembership(pool,{tenantId,actorUserId:ownerId,subjectUserId:partnerId,role:"partner",idempotencyKey:randomUUID()});
    await delegatePermission(pool,{tenantId,actorUserId:ownerId,subjectMembershipId:partnerMembership,grant:{locationId,feature:"operations",actions:["edit"],fields:["operations.*"],canDelegate:false},idempotencyKey:randomUUID()});
    const partnerSession=randomUUID();await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
      VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,[partnerSession,partnerId,randomUUID(),tenantId]);
    const partnerLate=await mutateFuel(pool,{...command,sessionId:partnerSession,idempotencyKey:randomUUID(),payload:{...command.payload,expected_version:2}});
    expect(partnerLate.version).toBe(3);expect(partnerLate.author_id).toBe(ownerId);expect(partnerLate.actor_id).toBe(partnerId);
    const late=await mutateFuel(pool,{...command,sessionId,idempotencyKey:randomUUID(),payload:{...command.payload,expected_version:3}});
    expect(late.version).toBe(4);expect(late.author_id).toBe(ownerId);
    const history=await discoverFuel(pool,{...base(),collection:"revisions",contributionId:String(row.id)});
    expect(new Set(history.items.map(i=>i.created_at)).size).toBe(1);expect(new Set(history.items.map(i=>i.editable_until)).size).toBe(1);
  });
  it("traverses representative volume with natural bounded PostgreSQL plans",async()=>{
    // A selected test must own its setup rather than depend on earlier cases.
    if(await getFuelWorksheet(pool,scope())===null)await create("opening","0",0);
    const worksheet=String((await getFuelWorksheet(pool,scope()))?.id);
    const author=String((await inspector.query("SELECT actor_id FROM bm_auth.sessions s JOIN LATERAL(SELECT s.user_id AS actor_id) a ON true WHERE s.id=$1",[sessionId])).rows[0]?.actor_id);
    const workloadAuthors=(await inspector.query<{id:string}>(`INSERT INTO bm_auth.users(id,email,name,email_verified)
      SELECT gen_random_uuid(),'fuel-load-'||gen_random_uuid()::text||'@example.test','Synthetic Fuel load contributor',true
      FROM generate_series(1,100) RETURNING id`)).rows.map(row=>row.id);
    // Synthetic workload uses the existing identity and business-day models.
    // 100 dates with 500 contributions each; the selected worksheet stays <1000.
    const days=await inspector.query(`SELECT d.id,d.business_date FROM generate_series(1,100) n CROSS JOIN LATERAL
      bm.operations_business_day_for_date($1,$2,'2026-01-01'::date+n,true) d`,[tenantId,locationId]);
    for(const day of days.rows){
      const w=randomUUID();await inspector.query(`INSERT INTO bm.fuel_worksheets(tenant_id,location_id,id,business_day_id,business_date,grade_id,tank_id,version)
        VALUES($1,$2,$3,$4,$5,$6,$7,1)`,[tenantId,locationId,w,day.id,day.business_date,gradeId,tankId]);
      await inspector.query(`WITH records AS(INSERT INTO bm.fuel_contributions(tenant_id,location_id,id,worksheet_id,kind,original_author_id,version,status)
        SELECT $1,$2,gen_random_uuid(),$3,'delivery',COALESCE(($6::uuid[])[1+(n%100)],$4::uuid),1,'active' FROM generate_series(1,500) n RETURNING *)
        INSERT INTO bm.fuel_revisions(tenant_id,location_id,contribution_id,version,gallons,occurred_at,actor_id,status)
        SELECT tenant_id,location_id,id,1,1,$5::date+interval '12 hours',original_author_id,'active' FROM records`,[tenantId,locationId,w,author,day.business_date,workloadAuthors]);
    }
    // Worksheet discovery needs representative worksheet volume too; 109
    // worksheet rows correctly favored a tiny sequential scan in the first run.
    await inspector.query(`WITH tanks AS(INSERT INTO bm.fuel_tanks(tenant_id,location_id,id,grade_id)
      SELECT $1,$2,gen_random_uuid(),$3 FROM generate_series(1,30) RETURNING *)
      INSERT INTO bm.fuel_worksheets(tenant_id,location_id,id,business_day_id,business_date,grade_id,tank_id,version)
      SELECT $1,$2,gen_random_uuid(),d.id,d.business_date,$3,t.id,1 FROM tanks t CROSS JOIN bm.business_days d
      WHERE d.tenant_id=$1 AND d.location_id=$2`,[tenantId,locationId,gradeId]);
    await inspector.query(`WITH records AS(INSERT INTO bm.fuel_contributions(tenant_id,location_id,id,worksheet_id,kind,original_author_id,version,status)
      SELECT $1,$2,gen_random_uuid(),$3,'delivery',$4,1,'active' FROM generate_series(1,500) RETURNING *)
      INSERT INTO bm.fuel_revisions(tenant_id,location_id,contribution_id,version,gallons,occurred_at,actor_id,status)
      SELECT tenant_id,location_id,id,1,1,'2026-10-12T12:00:00Z',$4,'active' FROM records`,[tenantId,locationId,worksheet,author]);
    await inspector.query("ANALYZE bm.fuel_contributions; ANALYZE bm.fuel_revisions; ANALYZE bm.fuel_worksheets");
    let page=await discoverFuel(pool,{...base(),collection:"contributions",worksheetId:worksheet,limit:37});
    const seen=new Set<string>();let pages=0;
    while(true){pages++;expect(page.items.length).toBeLessThanOrEqual(37);for(const item of page.items){expect(seen.has(String(item.id))).toBe(false);seen.add(String(item.id));}
      if(page.next===null)break;page=await discoverFuel(pool,{...base(),collection:"contributions",worksheetId:worksheet,limit:37,afterId:page.next,asOf:page.as_of,authority:page.authority});}
    const count=await inspector.query("SELECT count(*) FROM bm.fuel_contributions WHERE tenant_id=$1 AND worksheet_id=$2",[tenantId,worksheet]);
    expect(seen.size).toBe(Number(count.rows[0]?.count));expect(pages).toBeGreaterThan(10);
    const plans:Record<string,unknown>={};
    for(const [name,sql,args] of [
      ["contributions","SELECT id FROM bm.fuel_contributions WHERE tenant_id=$1 AND location_id=$2 AND worksheet_id=$3 ORDER BY id LIMIT 38",[tenantId,locationId,worksheet]],
      ["quantity_aggregate","SELECT sum(r.gallons) FROM bm.fuel_contributions c CROSS JOIN LATERAL (SELECT revision.gallons FROM bm.fuel_revisions revision WHERE revision.tenant_id=c.tenant_id AND revision.contribution_id=c.id AND revision.version=c.version LIMIT 1) r WHERE c.tenant_id=$1 AND c.location_id=$2 AND c.worksheet_id=$3 AND c.status='active'",[tenantId,locationId,worksheet]],
      ["worksheet","SELECT id FROM bm.fuel_worksheets WHERE tenant_id=$1 AND location_id=$2 AND business_date=$3::date ORDER BY id LIMIT 38",[tenantId,locationId,"2026-10-12"]],
      ["revisions","SELECT version FROM bm.fuel_revisions WHERE tenant_id=$1 AND contribution_id=$2 ORDER BY version LIMIT 38",[tenantId,[...seen][0]]]
    ] as const){const plan=(await inspector.query(`EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) ${sql}`,[...args])).rows[0]?.["QUERY PLAN"] as unknown;
      plans[name]=plan;expect(JSON.stringify(plan)).toMatch(/Index (?:Only )?Scan|Bitmap Index Scan/u);
      if(name==="quantity_aggregate"){expect(JSON.stringify(plan)).toContain("fuel_revisions_pkey");expect(JSON.stringify(plan)).not.toContain('"Node Type":"Seq Scan"');}}
    writeTestEvidence("plans.json",{volume:50500,workloadContributors:100,pages,selectedRows:seen.size,plans});
  });
  it.each(["1e3","+1","-0","1.0000001","1000000000000000000"])("rejects malformed/overflow %s before mutation",async gallons=>{
    const version=Number((await getFuelWorksheet(pool,scope()))?.version);
    await expect(create("delivery",gallons,version)).rejects.toMatchObject({code:"BM422"});
    expect((await getFuelWorksheet(pool,scope()))?.version).toBe(version);
  });
  it("Phase 1c: application requests with a time more than 15 minutes ahead are refused", async () => {
    const tomorrow = new Date(Date.now() + 30 * 3600000).toISOString().slice(0, 10);
    const soon = `${tomorrow}T12:00:00Z`;
    const today = tomorrow;
    const future = (extra: Record<string, unknown>) => mutateFuel(pool, { ...base(), action: "create", idempotencyKey: randomUUID(), enforceLargeAmountCap: true,
      payload: { business_date: today, grade_id: gradeId, tank_id: tankId, shift_assignment_id: null, kind: "opening", gallons: "10",
        occurred_at: soon, expected_worksheet_version: 0, ...extra } });
    await expect(future({})).rejects.toMatchObject({ constraint: "entry_time_in_future" });
  });
});
