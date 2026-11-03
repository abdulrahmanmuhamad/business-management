import { randomUUID } from "node:crypto";
import { expect,test } from "@playwright/test";
import { createScheduleVersion,publishScheduleVersion,revokeShiftAssignment } from "../../packages/database/dist/index.js";
import { actorContext,createHttpTenant,createTenantActor,grantOperations,inspectionPool,mutationHeaders,runtimePool } from "./bm013-http-helpers.js";

const readHeaders={origin:"http://localhost:3100","sec-fetch-site":"same-origin"};
const writeHeaders=(key=randomUUID())=>({...mutationHeaders(key),"sec-fetch-site":"same-origin"});

test("BM-020 authenticated HTTP oracle, strict decimal contracts, coverage and cursor fences",async({browser})=>{
  const pool=runtimePool(),inspector=inspectionPool();const target=await createHttpTenant(pool,"Synthetic BM-020 HTTP oracle");
  const owner=await actorContext(browser,target.owner),location=target.locations[0],root=`/api/v1/locations/${location}/fuel`;
  try{
    const configs=await owner.request.get(`${root}/grades`,{headers:readHeaders});expect(configs.status()).toBe(200);
    const config=await configs.json() as {items:{id:string;kind:string;label:string;grade_id:string|null}[]};
    const grade=config.items.find(i=>i.kind==="grade"&&i.label==="Regular");expect(grade).toBeDefined();
    const gradeId=grade?.id??"",tankId=config.items.find(i=>i.kind==="tank"&&i.grade_id===gradeId)?.id??"";
    const date=new Date().toISOString().slice(0,10),occurred_at=`${date}T${new Date().getUTCHours()>=13?"12:00":"00:00"}:00Z`;
    const worksheetQuery=`business_date=${date}&grade_id=${gradeId}&tank_id=${tankId}`;
    const contributed:string[]=[];
    for(const [index,[kind,gallons]] of [["opening","8500"],["delivery","3000"],["delivery","2000"],["sold","4200"]].entries()){
      const response=await owner.request.post(`${root}/contributions`,{headers:writeHeaders(),data:{business_date:date,grade_id:gradeId,tank_id:tankId,
        shift_assignment_id:null,kind,gallons,occurred_at,expected_worksheet_version:index}});
      expect(response.status(),await response.text()).toBe(201);contributed.push((await response.json() as {id:string}).id);
    }
    const coverage=await owner.request.post(`${root}/delivery-coverage`,{headers:writeHeaders(),data:{business_date:date,grade_id:gradeId,tank_id:tankId,
      shift_assignment_id:null,expected_version:4,mode:"complete_list",confirmed_delivery_ids:contributed.slice(1,3)}});
    expect(coverage.status(),await coverage.text()).toBe(200);
    const missing=await owner.request.get(`${root}?${worksheetQuery}`,{headers:readHeaders});
    expect(await missing.json()).toMatchObject({expected_closing:"9300",over_short:null,status:"incomplete"});
    const closing=await owner.request.post(`${root}/contributions`,{headers:writeHeaders(),data:{business_date:date,grade_id:gradeId,tank_id:tankId,
      shift_assignment_id:null,kind:"closing",gallons:"9250",occurred_at,expected_worksheet_version:5}});expect(closing.status()).toBe(201);
    const complete=await owner.request.get(`${root}?${worksheetQuery}`,{headers:readHeaders});
    const worksheet=await complete.json() as {id:string};expect(worksheet).toMatchObject({expected_closing:"9300",over_short:"-50",status:"complete"});
    expect(complete.headers()["cache-control"]).toContain("no-store");
    const pageResponse=await owner.request.get(`${root}/contributions?worksheet_id=${worksheet.id}&limit=2`,{headers:readHeaders});
    const page=await pageResponse.json() as {items:Record<string,unknown>[];next_cursor:string};expect(page.items).toHaveLength(2);
    expect(page.items.every(i=>!("notes" in i)&&!("reason" in i))).toBe(true);
    expect((await owner.request.get(`${root}/contributions?worksheet_id=${worksheet.id}&limit=2&cursor=${page.next_cursor}x`,{headers:readHeaders})).status()).toBe(400);
    expect((await owner.request.get(`${root}/contributions?worksheet_id=${worksheet.id}&limit=3&cursor=${page.next_cursor}`,{headers:readHeaders})).status()).toBe(400);
    const later=await owner.request.get(`${root}/contributions?worksheet_id=${worksheet.id}&limit=2&cursor=${page.next_cursor}`,{headers:readHeaders});expect(later.status()).toBe(200);
    const correction=await owner.request.post(`${root}/contributions/${contributed[1]}/corrections`,{headers:writeHeaders(),data:{expected_version:1,gallons:"3001",occurred_at,reason:"Synthetic correction"}});
    expect(correction.status(),await correction.text()).toBe(200);
    expect(await (await owner.request.get(`${root}?${worksheetQuery}`,{headers:readHeaders})).json()).toMatchObject({status:"incomplete",over_short:null,delivery_coverage:{state:"stale"}});
    expect((await owner.request.get(`${root}/contributions?worksheet_id=${worksheet.id}&limit=2&cursor=${page.next_cursor}`,{headers:readHeaders})).status()).toBe(409);
    const revisions=await owner.request.get(`${root}/contributions/${contributed[1]}/revisions?limit=1`,{headers:readHeaders});expect(revisions.status()).toBe(200);
    for(const gallons of [1,"1e3","-0","+1","1.0000001","1000000000000000000"]){
      const invalid=await owner.request.post(`${root}/contributions`,{headers:writeHeaders(),data:{business_date:date,grade_id:gradeId,tank_id:tankId,
        shift_assignment_id:null,kind:"delivery",gallons,occurred_at,expected_worksheet_version:7}});expect(invalid.status()).toBe(400);
    }
    const forged=await owner.request.post(`${root}/contributions`,{headers:writeHeaders(),data:{business_date:date,grade_id:gradeId,tank_id:tankId,
      shift_assignment_id:null,kind:"delivery",gallons:"1",occurred_at,expected_worksheet_version:7,author_id:target.owner.userId}});expect(forged.status()).toBe(400);
    expect((await owner.request.get(`/api/v1/locations/${target.locations[2]}/fuel/grades`,{headers:readHeaders})).status()).toBe(404);
    const other=await createHttpTenant(pool,"Synthetic BM-020 other tenant");const outsider=await actorContext(browser,other.owner);
    try{expect((await outsider.request.get(`${root}/grades`,{headers:readHeaders})).status()).toBe(404);}finally{await outsider.close();}
    await inspector.query("UPDATE bm_auth.sessions SET expires_at=statement_timestamp()-interval '1 second' WHERE id=$1",[target.owner.sessionId]);
    expect((await owner.request.get(`${root}/grades`,{headers:readHeaders})).status()).toBe(401);
  }finally{await owner.close();await Promise.all([pool.end(),inspector.end()]);}
});

test("BM-020 employees contribute independently; own corrections survive live expiry; management is delegated",async({browser})=>{
  const pool=runtimePool(),inspector=inspectionPool();const target=await createHttpTenant(pool,"Synthetic BM-020 authority");
  const location=target.locations[0],root=`/api/v1/locations/${location}/fuel`;
  const employeeA=await createTenantActor(pool,target,"employee",[location],"fuel-a"),employeeB=await createTenantActor(pool,target,"employee",[location],"fuel-b");
  const manager=await createTenantActor(pool,target,"manager",[location],"fuel-manager"),partner=await createTenantActor(pool,target,"partner",[],"fuel-partner");
  await grantOperations(pool,target,manager,location,["view","create","edit","cancel","manage_settings"]);
  await grantOperations(pool,target,partner,location,["view","create","edit","cancel"]);
  const contexts=await Promise.all([target.owner,employeeA,employeeB,manager,partner].map(a=>actorContext(browser,a)));
  const [owner,a,b,m,p]=contexts;if(!owner||!a||!b||!m||!p)throw new Error("contexts missing");
  try{
    expect((await m.request.get(`/api/v1/locations/${target.locations[1]}/fuel/grades`,{headers:readHeaders})).status()).toBe(404);
    const config=await (await owner.request.get(`${root}/grades`,{headers:readHeaders})).json() as {items:{id:string;kind:string;label:string;grade_id:string|null}[]};
    const gradeId=config.items.find(i=>i.kind==="grade"&&i.label==="Regular")?.id??"",tankId=config.items.find(i=>i.kind==="tank"&&i.grade_id===gradeId)?.id??"";
    const now=Math.floor(Date.now()/1000)*1000,start=new Date(now-3600000),end=new Date(now+3600000),date=new Date(now).toISOString().slice(0,10);
    const draft=await createScheduleVersion(pool,{sessionId:target.owner.sessionId,locationId:location,label:"Fuel live assignments",idempotencyKey:randomUUID()});
    const published=await publishScheduleVersion(pool,{sessionId:target.owner.sessionId,scheduleVersionId:draft.scheduleVersionId,expectedScheduleVersion:draft.version,
      assignments:[employeeA,employeeB].map(actor=>({employeeLocationId:actor.employeeLocationIds[0]??"",localDate:start.toISOString().slice(0,10),
        localStartAt:start.toISOString().slice(0,19),localEndAt:end.toISOString().slice(0,19),resolvedStartAt:start.toISOString(),resolvedEndAt:end.toISOString(),
        startUtcOffsetSeconds:0,endUtcOffsetSeconds:0,responsibilities:["operations"],overlapApproved:false})),idempotencyKey:randomUUID()});
    const body={business_date:date,grade_id:gradeId,tank_id:tankId,shift_assignment_id:published.assignmentIds[0],kind:"opening",gallons:"8500",occurred_at:new Date(now).toISOString(),expected_worksheet_version:0};
    const opening=await a.request.post(`${root}/contributions`,{headers:writeHeaders(),data:body});expect(opening.status(),await opening.text()).toBe(201);
    const saved=await opening.json() as {id:string;author_id:string};expect(saved.author_id).toBe(employeeA.userId);
    const correction={expected_version:1,gallons:"8501",occurred_at:new Date(now).toISOString(),reason:"Synthetic correction"};
    expect((await b.request.post(`${root}/contributions/${saved.id}/corrections`,{headers:writeHeaders(),data:correction})).status()).toBe(404);
    const delivery=await b.request.post(`${root}/contributions`,{headers:writeHeaders(),data:{...body,shift_assignment_id:published.assignmentIds[1],kind:"delivery",gallons:"3000",expected_worksheet_version:1}});
    expect(delivery.status(),await delivery.text()).toBe(201);const savedDelivery=await delivery.json() as {id:string;author_id:string};expect(savedDelivery).toMatchObject({author_id:employeeB.userId});
    expect((await m.request.post(`${root}/contributions/${saved.id}/corrections`,{headers:writeHeaders(),data:correction})).status()).toBe(200);
    expect((await p.request.post(`${root}/contributions/${saved.id}/corrections`,{headers:writeHeaders(),data:{...correction,expected_version:2}})).status()).toBe(200);
    const confirmationBody={business_date:date,grade_id:gradeId,tank_id:tankId,shift_assignment_id:published.assignmentIds[0],
      expected_version:4,mode:"complete_list",confirmed_delivery_ids:[savedDelivery.id]};
    const confirmation=await a.request.post(`${root}/delivery-coverage`,{headers:writeHeaders(),data:confirmationBody});expect(confirmation.status(),await confirmation.text()).toBe(200);
    let scheduleVersion=published.version;
    for(const assignmentId of published.assignmentIds){const receipt=await revokeShiftAssignment(pool,{sessionId:target.owner.sessionId,
      assignmentId,expectedAssignmentVersion:1,expectedScheduleVersion:scheduleVersion,reason:"Synthetic live access ended",idempotencyKey:randomUUID()});
      scheduleVersion=receipt.scheduleVersion;}
    // Current Operations View follows the active location assignment, while
    // creation and ownership-limited corrections retain their distinct gates.
    expect((await a.request.get(`${root}/grades`,{headers:readHeaders})).status()).toBe(200);
    expect((await a.request.get(`${root}?business_date=2020-01-01&grade_id=${gradeId}&tank_id=${tankId}`,{headers:readHeaders})).status()).toBe(404);
    expect((await a.request.get(`/api/v1/locations/${target.locations[1]}/fuel/grades`,{headers:readHeaders})).status()).toBe(404);
    const own=await a.request.post(`${root}/contributions/${saved.id}/corrections`,{headers:writeHeaders(),data:{...correction,expected_version:3}});expect(own.status(),await own.text()).toBe(200);
    expect(await own.json()).toMatchObject({author_id:employeeA.userId,actor_id:employeeA.userId});
    const confirmKey=randomUUID(),ownConfirmation={...confirmationBody,expected_version:6};
    expect((await a.request.post(`${root}/delivery-coverage`,{headers:writeHeaders(confirmKey),data:ownConfirmation})).status()).toBe(200);
    expect((await a.request.post(`${root}/delivery-coverage`,{headers:writeHeaders(confirmKey),data:ownConfirmation})).status()).toBe(200);
    expect((await b.request.post(`${root}/delivery-coverage`,{headers:writeHeaders(),data:{...ownConfirmation,expected_version:7}})).status()).toBe(404);
    await inspector.query("UPDATE bm.permission_grants SET actions=array_remove(actions,'view'),version=version+1 WHERE tenant_id=$1 AND membership_id=$2 AND feature='operations'",[target.tenantId,employeeA.membershipId]);
    expect((await a.request.get(`${root}/grades`,{headers:readHeaders})).status()).toBe(404);
    await inspector.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=statement_timestamp(),version=version+1 WHERE tenant_id=$1 AND id=$2",[target.tenantId,employeeA.membershipId]);
    expect((await a.request.post(`${root}/contributions/${saved.id}/corrections`,{headers:writeHeaders(),data:{...correction,expected_version:4}})).status()).toBe(401);
  }finally{await Promise.all(contexts.map(c=>c.close()));await Promise.all([pool.end(),inspector.end()]);}
});
