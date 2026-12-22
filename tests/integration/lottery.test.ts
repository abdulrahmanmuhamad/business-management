import { required } from "../support/required-value";
import { randomUUID } from "node:crypto";
import { existsSync,readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { createDatabasePool,createTenantFoundation,provisionIdentity,provisionTenantPrimaryOwner,addTenantMembership,assignLocation,
  configureLottery,getLotteryDay,mutateLottery,discoverLottery,delegatePermission,requestSupportGrant,approveOrExtendSupportGrant,revokeSupportGrant,
  submitPosReport,recordEvidencedSales } from "@bm/database";
import { seedEbtPos } from "../support/ebt-pos-fixture";
import { writeQueryPlanEvidence } from "../support/test-evidence";
import { restrictPartner } from "../support/restricted-partner.js";
if(existsSync(".env"))process.loadEnvFile(".env");
const pool=createDatabasePool(process.env.TEST_DATABASE_URL??""),inspect=createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL??"");
const tenant=randomUUID(),location=randomUUID(),foreign=randomUUID(),foreignLocation=randomUUID();
const contractRequire=createRequire(new URL("../../packages/contracts/package.json",import.meta.url));
const Ajv=contractRequire("ajv/dist/2020.js").default,addFormats=contractRequire("ajv-formats").default;
const ajv=new Ajv({strict:false});addFormats(ajv);
const schemas=JSON.parse(readFileSync("docs/m0/contracts/schemas.json","utf8"));
function assertContract(name:string,value:unknown){const validate=ajv.compile({$ref:`#/$defs/${name}`,$defs:schemas.$defs});expect(validate(value),JSON.stringify(validate.errors)).toBe(true);}
let owner:string,ownerId:string,date:string;
const employees:{session:string;user:string;member:string;relation:string}[]=[];
const delegated:Partial<Record<"manager"|"partner",string>>={};
const base=()=>({sessionId:owner,locationId:location});
const payload=(component="Lottery Sales",field="Actual",units="142000")=>({business_date:date,component,field,amount:{currency:"USD",minor_units:units}});
const create=(p=payload(),sessionId=employees[0]?.session??owner,key=randomUUID())=>mutateLottery(pool,{sessionId,locationId:location,action:"create",payload:p,idempotencyKey:key});
const command=(id:string,action:"correct"|"cancel",v:number,sessionId=owner,key=randomUUID(),units="142000")=>mutateLottery(pool,{sessionId,locationId:location,recordId:id,action,
  payload:{expected_version:v,reason:"Synthetic review correction",...(action==="correct"?{amount:{currency:"USD",minor_units:units}}:{})},idempotencyKey:key});
const session=async(user:string)=>{const id=randomUUID();await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
  VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,[id,user,randomUUID(),tenant]);return id;};
async function effects(){return JSON.stringify((await inspect.query(`SELECT
  (SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM bm.lottery_contributions c WHERE tenant_id=$1) records,
  (SELECT count(*) FROM bm.lottery_revisions WHERE tenant_id=$1) revisions,
  (SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1) audit,
  (SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1) outbox,
  (SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1) commands,
  (SELECT count(*) FROM bm.business_days WHERE tenant_id=$1) days`,[tenant])).rows);}
describe("BM-022 exact comparisons and secure manual commands",()=>{
  beforeAll(async()=>{
    date=new Date().toISOString().slice(0,10);
    await createTenantFoundation(pool,{tenantId:tenant,legalEntityId:randomUUID(),locationId:location,tenantName:"Synthetic Lottery",legalEntityName:"Synthetic entity",locationName:"Synthetic station",locationType:"gas_station",timezone:"UTC",currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00",businessDayCutoff:"00:00"});
    await createTenantFoundation(pool,{tenantId:foreign,legalEntityId:randomUUID(),locationId:foreignLocation,tenantName:"Foreign synthetic",legalEntityName:"Foreign",locationName:"Foreign",locationType:"gas_station",timezone:"UTC",currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00",businessDayCutoff:"00:00"});
    ownerId=await provisionIdentity(pool,{email:`lottery-owner-${randomUUID()}@example.test`,name:"Synthetic owner",emailVerified:true});await provisionTenantPrimaryOwner(pool,tenant,ownerId);owner=await session(ownerId);
    for(let i=0;i<2;i++){const user=await provisionIdentity(pool,{email:`lottery-${randomUUID()}@example.test`,name:"Synthetic employee",emailVerified:true});
      const member=await addTenantMembership(pool,{tenantId:tenant,actorUserId:ownerId,subjectUserId:user,role:"employee",idempotencyKey:randomUUID()});
      const relation=await assignLocation(pool,{tenantId:tenant,actorUserId:ownerId,membershipId:member,locationId:location,role:"employee",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});employees.push({user,member,relation,session:await session(user)});}
  });
  afterAll(async()=>{await Promise.all([pool.end(),inspect.end()]);});
  it("disabled settings and commands are nondisclosing with no side effects",async()=>{
    expect(await configureLottery(pool,base())).toEqual({enabled:false,version:0});const before=await effects();
    await expect(create()).rejects.toMatchObject({code:"BM404"});await expect(getLotteryDay(pool,{...base(),businessDate:date})).rejects.toMatchObject({code:"BM404"});expect(await effects()).toBe(before);
    await configureLottery(pool,{...base(),enabled:true,expectedVersion:0,idempotencyKey:randomUUID()});
    await expect(configureLottery(pool,{sessionId:required(employees[0]).session,locationId:location,enabled:false,expectedVersion:1,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"BM404"});
  });
  it("assignment-only access without schedules, exact AT-21 and unchanged evidenced POS",async()=>{
    expect((await inspect.query("SELECT count(*) FROM bm.shift_assignments WHERE tenant_id=$1",[tenant])).rows[0]?.count).toBe("0");
    await seedEbtPos({submitPosReport,recordEvidencedSales},pool,inspect,{tenant,location,ownerId,sessionId:owner,date});
    const pos=async()=>JSON.stringify((await inspect.query("SELECT to_jsonb(s) data FROM bm.evidenced_sales s WHERE tenant_id=$1",[tenant])).rows);const before=await pos();expect(JSON.parse(before)).toHaveLength(1);
    await create();let day=await getLotteryDay(pool,{sessionId:required(employees[1]).session,locationId:location,businessDate:date});expect(day.lottery_sales.status).toBe("incomplete");expect(day.lottery_sales.difference).toBeNull();
    await create(payload("Lottery Sales","Registered","140000"),required(employees[1]).session);
    await create(payload("Lottery Payouts","Actual","57000"));await create(payload("Lottery Payouts","Registered","58000"),required(employees[1]).session);
    await create(payload("Scratch-Off Sales","Actual","88000"));await create(payload("Scratch-Off Sales","Registered","90000"),required(employees[1]).session);
    day=await getLotteryDay(pool,{...base(),businessDate:date});
    assertContract("LotteryDay",day);
    expect(day.lottery_sales.difference).toEqual({currency:"USD",minor_units:"2000"});expect(day.lottery_payouts.difference).toEqual({currency:"USD",minor_units:"-1000"});expect(day.scratch_off_sales.difference).toEqual({currency:"USD",minor_units:"-2000"});
    expect(Object.keys(day).sort()).toEqual(["business_date","can_create","currency","currency_precision","lottery_payouts","lottery_sales","scratch_off_sales","timezone"]);
    expect(await pos()).toBe(before);
  });
  it("independent attribution, other employee overwrite and forged IDs deny without residue",async()=>{
    const day=await getLotteryDay(pool,{...base(),businessDate:date}),cell=day.lottery_sales.registered as Record<string,unknown>;
    expect(cell.author_id).toBe(required(employees[1]).user);const before=await effects();
    await expect(command(String(cell.id),"correct",1,required(employees[0]).session)).rejects.toMatchObject({code:"BM404"});
    await expect(getLotteryDay(pool,{...base(),locationId:randomUUID(),businessDate:date})).rejects.toMatchObject({code:"BM404"});
    await expect(getLotteryDay(pool,{...base(),locationId:foreignLocation,businessDate:date})).rejects.toMatchObject({code:"BM404"});
    await expect(mutateLottery(pool,{...base(),locationId:foreignLocation,action:"correct",recordId:String(cell.id),payload:{expected_version:1,reason:"Forged tenant/location",amount:{currency:"USD",minor_units:"1"}},idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"BM404"});
    await expect(discoverLottery(pool,{sessionId:required(employees[0]).session,personal:true,collection:"detail",contributionId:String(cell.id)})).rejects.toMatchObject({code:"BM404"});
    await expect(command(randomUUID(),"cancel",1)).rejects.toMatchObject({code:"BM404"});expect(await effects()).toBe(before);
  });
  it.each(["-1","01","1e3","9223372036854775808"])("rejects malformed or overflow money %s",async units=>{
    const before=await effects();await expect(create(payload("Lottery Sales","Actual",units))).rejects.toMatchObject({code:"BM422"});expect(await effects()).toBe(before);
  });
  it("mixed currency, unknown fields and forged shift reject",async()=>{
    const before=await effects();await expect(create({...payload(),amount:{currency:"EUR",minor_units:"1"}})).rejects.toMatchObject({code:"BM422"});
    await expect(create({...payload(),author_id:ownerId} as ReturnType<typeof payload>)).rejects.toMatchObject({code:"BM422"});
    await expect(create({...payload(),shift_assignment_id:randomUUID()} as ReturnType<typeof payload>)).rejects.toMatchObject({code:"BM404"});expect(await effects()).toBe(before);
  });
  it("immutable save/authorship, canonical replay, changed payload and stale head",async()=>{
    const day=await getLotteryDay(pool,{...base(),businessDate:date}),cell=day.lottery_sales.actual as Record<string,unknown>,key=randomUUID();
    const result=await command(String(cell.id),"correct",1,required(employees[0]).session,key,"142001");expect(result.created_at).toBe(cell.created_at);expect(result.editable_until).toBe(cell.editable_until);expect(result.author_id).toBe(cell.author_id);
    assertContract("LotteryContribution",result);
    assertContract("LotteryDetail",await discoverLottery(pool,{...base(),personal:false,collection:"detail",contributionId:String(cell.id)}));
    expect(await command(String(cell.id),"correct",1,required(employees[0]).session,key,"142001")).toEqual(result);
    const before=await effects();await expect(command(String(cell.id),"correct",1,required(employees[0]).session,key,"2")).rejects.toMatchObject({code:"BM409",constraint:"lottery_idempotency_conflict"});
    await expect(command(String(cell.id),"correct",1)).rejects.toMatchObject({code:"BM409"});expect(await effects()).toBe(before);
    const history=await discoverLottery(pool,{sessionId:required(employees[0]).session,personal:true,collection:"revisions",contributionId:String(cell.id)});expect(history.items.map(r=>r.version)).toEqual([1,2]);
    expect((await inspect.query("SELECT bm.lottery_within_deadline($1::timestamptz,$1::timestamptz+interval '36 hours') allowed",[cell.created_at])).rows[0]?.allowed).toBe(false);
    expect((await inspect.query("SELECT bm.lottery_within_deadline($1::timestamptz,$1::timestamptz+interval '36 hours'-interval '1 microsecond') allowed",[cell.created_at])).rows[0]?.allowed).toBe(true);
    await expect(inspect.query("UPDATE bm.lottery_revisions SET minor_units=0 WHERE tenant_id=$1",[tenant])).rejects.toMatchObject({code:"55000"});
  });
  it("genuine concurrent corrections have one winner and no losing command side effects",async()=>{
    const cell=(await getLotteryDay(pool,{...base(),businessDate:date})).lottery_sales.actual as Record<string,unknown>,keys=[randomUUID(),randomUUID()];
    const results=await Promise.allSettled(keys.map(k=>command(String(cell.id),"correct",2,owner,k,"142000")));expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    expect((results.find(r=>r.status==="rejected") as PromiseRejectedResult).reason.code).toBe("BM409");
    expect((await inspect.query("SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1 AND idempotency_key=ANY($2::text[])",[tenant,keys])).rows[0]?.count).toBe("1");
    expect((await inspect.query("SELECT count(*) FROM bm.lottery_revisions WHERE tenant_id=$1 AND contribution_id=$2",[tenant,cell.id])).rows[0]?.count).toBe("3");
  });
  it("cancellation affects only its row; concurrent replacement has one winner; explicit zero is complete",async()=>{
    const cell=(await getLotteryDay(pool,{...base(),businessDate:date})).lottery_payouts.actual as Record<string,unknown>;
    await command(String(cell.id),"cancel",1);let day=await getLotteryDay(pool,{...base(),businessDate:date});expect(day.lottery_payouts.difference).toBeNull();expect(day.lottery_sales.status).toBe("complete");expect(day.scratch_off_sales.status).toBe("complete");
    const keys=[randomUUID(),randomUUID()],result=await Promise.allSettled(keys.map(k=>create(payload("Lottery Payouts","Actual","0"),required(employees[0]).session,k)));expect(result.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    expect((await inspect.query("SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1 AND idempotency_key=ANY($2::text[])",[tenant,keys])).rows[0]?.count).toBe("1");
    day=await getLotteryDay(pool,{...base(),businessDate:date});expect(day.lottery_payouts.status).toBe("complete");expect(day.lottery_payouts.difference).toEqual({currency:"USD",minor_units:"-58000"});
    const history=await discoverLottery(pool,{...base(),personal:false,collection:"revisions",contributionId:String(cell.id)});expect(history.items.map(r=>r.status)).toEqual(["active","cancelled"]);
  });
  it("manager/partner delegation is exact and support respects READ_ONLY/FULL scope",async()=>{
    for(const role of ["manager","partner"] as const){const user=await provisionIdentity(pool,{email:`lottery-${role}-${randomUUID()}@example.test`,name:role,emailVerified:true});
      const member=await addTenantMembership(pool,{tenantId:tenant,actorUserId:ownerId,subjectUserId:user,role,idempotencyKey:randomUUID()});
      if(role==="partner")await restrictPartner(pool,{tenantId:tenant,ownerUserId:ownerId,membershipId:member});
      if(role==="manager")await assignLocation(pool,{tenantId:tenant,actorUserId:ownerId,membershipId:member,locationId:location,role:"manager",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
      delegated[role]=await session(user);await expect(getLotteryDay(pool,{sessionId:required(delegated[role]),locationId:location,businessDate:date})).rejects.toMatchObject({code:"BM404"});
      await delegatePermission(pool,{tenantId:tenant,actorUserId:ownerId,subjectMembershipId:member,grant:{locationId:location,feature:"operations",actions:["view","create","edit","cancel"],fields:["operations.*"],canDelegate:false},idempotencyKey:randomUUID()});
      expect((await getLotteryDay(pool,{sessionId:required(delegated[role]),locationId:location,businessDate:date})).lottery_sales.status).toBe("complete");}
    const admin=await provisionIdentity(pool,{email:`lottery-support-${randomUUID()}@example.test`,name:"Support",emailVerified:true});await inspect.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)",[admin]);const adminSession=await session(admin);
    await expect(getLotteryDay(pool,{sessionId:adminSession,locationId:location,businessDate:date})).rejects.toMatchObject({code:"BM404"});
    await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=NULL WHERE id=$1",[adminSession]);
    for(const mode of ["READ_ONLY","FULL"] as const){const startsAt=new Date(Date.now()-1000).toISOString(),endsAt=new Date(Date.now()+3600000).toISOString(),actions=mode==="READ_ONLY"?["view"] as const:["view","edit"] as const;
      const requested=await requestSupportGrant(pool,{sessionId:adminSession,administratorId:admin,locationIds:[location],recordTypes:["operations"],mode,actions,fields:["operations.*"],startsAt,endsAt,idempotencyKey:randomUUID()});
      const grant=await approveOrExtendSupportGrant(pool,{sessionId:owner,grantId:requested.id,expectedVersion:requested.version,mode,recordTypes:["operations"],actions,fields:["operations.*"],startsAt,endsAt,idempotencyKey:randomUUID()});
      await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=$2,selected_support_grant_id=$3 WHERE id=$1",[adminSession,tenant,grant.id]);
      const cell=(await getLotteryDay(pool,{sessionId:adminSession,supportGrantId:grant.id,locationId:location,businessDate:date})).lottery_sales.actual as Record<string,unknown>;
      const attempt=mutateLottery(pool,{sessionId:adminSession,supportGrantId:grant.id,locationId:location,action:"correct",recordId:String(cell.id),payload:{expected_version:cell.version,reason:"Synthetic support",amount:{currency:"USD",minor_units:"142000"}},idempotencyKey:randomUUID()});
      if(mode==="READ_ONLY")await expect(attempt).rejects.toMatchObject({code:"BM404"});else expect((await attempt).actor_id).toBe(admin);
      await expect(getLotteryDay(pool,{sessionId:adminSession,supportGrantId:grant.id,locationId:randomUUID(),businessDate:date})).rejects.toMatchObject({code:"BM404"});
      await revokeSupportGrant(pool,{sessionId:owner,grantId:grant.id,expectedVersion:grant.version,idempotencyKey:randomUUID()});
      await expect(getLotteryDay(pool,{sessionId:adminSession,supportGrantId:grant.id,locationId:location,businessDate:date})).rejects.toMatchObject({code:"BM404"});
      await pool.query("UPDATE bm_auth.sessions SET selected_tenant_id=NULL,selected_support_grant_id=NULL WHERE id=$1",[adminSession]);
    }
  });
  it("bounded personal traversal, own history after assignment loss, shared/replay denial after revocation",async()=>{
    const employee=required(employees[0]),all:string[]=[],active:string[]=[];let page=await discoverLottery(pool,{sessionId:employee.session,personal:true,collection:"contributions",limit:1});
    while(true){all.push(...page.items.map(r=>String(r.id)));active.push(...page.items.filter(r=>r.status==="active").map(r=>String(r.id)));if(page.next===null)break;page=await discoverLottery(pool,{sessionId:employee.session,personal:true,collection:"contributions",limit:1,afterId:page.next,asOf:page.as_of,authority:page.authority});}
    expect(new Set(all).size).toBe(all.length);expect(all).toHaveLength(4);
    const shared=await discoverLottery(pool,{sessionId:employee.session,locationId:location,personal:false,collection:"revisions",contributionId:active[0],limit:1});
    await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive',version=version+1 WHERE tenant_id=$1 AND id=$2",[tenant,employee.relation]);
    await expect(getLotteryDay(pool,{sessionId:employee.session,locationId:location,businessDate:date})).rejects.toMatchObject({code:"BM404"});
    await expect(discoverLottery(pool,{sessionId:employee.session,locationId:location,personal:false,collection:"revisions",contributionId:active[0],limit:1,
      asOf:shared.as_of,authority:shared.authority,afterVersion:shared.last_version??1,headVersion:shared.head_version??1})).rejects.toMatchObject({code:"BM404"});
    const record=await discoverLottery(pool,{sessionId:employee.session,personal:true,collection:"detail",contributionId:active[0]});expect(record.author_id).toBe(employee.user);
    const key=randomUUID();await command(String(record.id),"correct",Number(record.version),employee.session,key);
    await inspect.query("UPDATE bm.permission_grants SET revoked_at=clock_timestamp(),version=version+1 WHERE tenant_id=$1 AND membership_id=$2 AND feature='operations'",[tenant,employee.member]);
    const before=await effects();await expect(command(String(record.id),"correct",Number(record.version),employee.session,key)).rejects.toMatchObject({code:"BM404"});
    await expect(discoverLottery(pool,{sessionId:employee.session,personal:true,collection:"detail",contributionId:String(record.id)})).rejects.toMatchObject({code:"BM404"});expect(await effects()).toBe(before);
    await inspect.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=clock_timestamp(),version=version+1 WHERE tenant_id=$1 AND id=$2",[tenant,employee.member]);
    await expect(discoverLottery(pool,{sessionId:employee.session,personal:true,collection:"contributions"})).rejects.toMatchObject({code:"BM404"});
  });
  it("natural first/later keyset plans and reference-only events",async()=>{
    // Ninety days of retained historical identities across two authors. The
    // reader owns 12/132 per day; other authors dominate the location history.
    // generated only in this synthetic test tenant. No runtime commands claimed.
    const ownerMembership=(await inspect.query("SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2",[tenant,ownerId])).rows[0]?.id;
    const fixture=await inspect.connect();
    try {await fixture.query("BEGIN");
    // Materialize the same 90 x 132 identities once. Revisions use those exact
    // newly inserted IDs instead of repeating an anti-join over retained history.
    await fixture.query(`CREATE TEMP TABLE bm022_plan_fixture ON COMMIT DROP AS
      WITH days AS MATERIALIZED(SELECT d.id FROM generate_series(1,90) day_number CROSS JOIN LATERAL
        bm.operations_business_day_for_date($1::uuid,$2::uuid,$3::date-day_number,true) d)
      SELECT gen_random_uuid() id,days.id business_day_id,n,
        CASE WHEN n<=12 THEN $4::uuid ELSE $6::uuid END original_author_id,
        CASE WHEN n<=12 THEN $5::uuid ELSE $7::uuid END original_membership_id,
        clock_timestamp()-interval '1 day' first_saved_at
      FROM days CROSS JOIN generate_series(1,132) n`,
      [tenant,location,date,required(employees[1]).user,required(employees[1]).member,ownerId,ownerMembership]);
    await fixture.query(`INSERT INTO bm.lottery_contributions(tenant_id,location_id,id,business_day_id,component,field,original_author_id,original_membership_id,original_author_kind,first_saved_at,version,status)
      SELECT $1,$2,f.id,f.business_day_id,(ARRAY['Lottery Sales','Lottery Payouts','Scratch-Off Sales'])[1+(f.n%3)],
        CASE WHEN f.n%2=0 THEN 'Actual' ELSE 'Registered' END,f.original_author_id,f.original_membership_id,
        'tenant_membership',f.first_saved_at,1,'cancelled' FROM bm022_plan_fixture f`,[tenant,location]);
    await fixture.query(`INSERT INTO bm.lottery_revisions
      SELECT $1::uuid,$2::uuid,f.id,1,0,f.original_author_id,'cancelled',NULL,f.first_saved_at
      FROM bm022_plan_fixture f`,[tenant,location]);
      await fixture.query("COMMIT");
    }catch(error){await fixture.query("ROLLBACK");throw error;}finally{fixture.release();}
    expect((await inspect.query("SELECT count(*) FROM bm.lottery_contributions c JOIN bm.business_days d ON d.tenant_id=c.tenant_id AND d.id=c.business_day_id WHERE c.tenant_id=$1 AND d.business_date<$2::date",[tenant,date])).rows[0]?.count).toBe("11880");
    await inspect.query("ANALYZE bm.lottery_contributions; ANALYZE bm.lottery_revisions");
    const middle=(await inspect.query("SELECT id FROM bm.lottery_contributions WHERE tenant_id=$1 AND original_membership_id=$2 ORDER BY id OFFSET 540 LIMIT 1",[tenant,required(employees[1]).member])).rows[0]?.id;
    const plans=[];for(const after of [null,middle]){const plan=(await inspect.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT f.id,s.version FROM bm.lottery_contributions f
      CROSS JOIN LATERAL(SELECT r.version FROM bm.lottery_revisions r WHERE r.tenant_id=f.tenant_id AND r.contribution_id=f.id ORDER BY r.version DESC LIMIT 1) s
      WHERE f.tenant_id=$1 AND f.original_membership_id=$2 AND ($3::uuid IS NULL OR f.id>$3) ORDER BY f.id LIMIT 26`,[tenant,required(employees[1]).member,after])).rows;
      expect(JSON.stringify(plan)).toContain("lottery_personal_page");plans.push(plan);}
    writeQueryPlanEvidence({synthetic:true,fixture_days:90,fixture_identities:11880,reader_identities:1080,plans});
    const events=await inspect.query("SELECT payload FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_type='lottery'",[tenant]);expect(events.rowCount).toBeGreaterThan(6);
    for(const {payload:p} of events.rows){expect(p.record_kind).toBe("lottery");expect(JSON.stringify(p)).not.toMatch(/minor_units|reason|registered|payroll|amount/);}
  });
  it("employee and manager deadlines deny late changes; original author/save and historical values survive owner correction",async()=>{
    const original=(await getLotteryDay(pool,{...base(),businessDate:date})).scratch_off_sales.registered as Record<string,unknown>,id=randomUUID();
    const previousDate=new Date(Date.parse(date+"T00:00:00Z")-86400000).toISOString().slice(0,10);
    const day=(await inspect.query("SELECT id FROM bm.operations_business_day_for_date($1,$2,$3::date,true)",[tenant,location,previousDate])).rows[0]?.id;
    await inspect.query(`INSERT INTO bm.lottery_contributions(tenant_id,location_id,id,business_day_id,shift_assignment_id,component,field,original_author_id,original_membership_id,original_author_kind,first_saved_at,version,status)
      SELECT tenant_id,location_id,$2,$3,NULL,component,field,original_author_id,original_membership_id,original_author_kind,clock_timestamp()-interval '36 hours',1,'active'
      FROM bm.lottery_contributions WHERE tenant_id=$1 AND id=$4`,[tenant,id,day,original.id]);
    await inspect.query("INSERT INTO bm.lottery_revisions VALUES($1,$2,$3,1,90000,$4,'active',NULL,clock_timestamp()-interval '36 hours')",[tenant,location,id,required(employees[1]).user]);
    const before=await effects();await expect(command(id,"correct",1,required(employees[1]).session)).rejects.toMatchObject({code:"BM404"});
    await expect(command(id,"correct",1,required(delegated.manager))).rejects.toMatchObject({code:"BM404"});expect(await effects()).toBe(before);
    const detail=await discoverLottery(pool,{sessionId:required(employees[1]).session,personal:true,collection:"detail",contributionId:id});
    const changed=await command(id,"correct",1);expect(changed.created_at).toBe(detail.created_at);expect(changed.editable_until).toBe(detail.editable_until);expect(changed.author_id).toBe(detail.author_id);
    expect((await discoverLottery(pool,{...base(),personal:false,collection:"revisions",contributionId:id})).items.map(r=>(r.amount as Record<string,unknown>).minor_units)).toEqual(["90000","142000"]);
  });
  it("Phase 1c: application requests above the location limit need a manager or owner confirmation", async () => {
    const active = (await inspect.query("SELECT id::text, version FROM bm.lottery_contributions WHERE tenant_id=$1 AND status='active' ORDER BY id LIMIT 1", [tenant])).rows[0];
    expect(active).toBeDefined();
    const correction = { sessionId: owner, locationId: location, action: "correct" as const, recordId: String(active.id), enforceLargeAmountCap: true,
      payload: { expected_version: active.version, reason: "Synthetic large amount", amount: { currency: "USD", minor_units: "300000" } } };
    await expect(mutateLottery(pool, { ...correction, idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ constraint: "large_amount_confirmation_required" });
    const saved = await mutateLottery(pool, { ...correction, largeAmountConfirmed: true, idempotencyKey: randomUUID() });
    expect((saved.amount as Record<string, unknown>).minor_units).toBe("300000");
  });
});
