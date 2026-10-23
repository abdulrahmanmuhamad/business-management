import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createScheduleVersion, publishScheduleVersion, revokeShiftAssignment } from "../../packages/database/dist/index.js";
import { actorContext, createHttpTenant, createTenantActor, createSupportActor, inspectionPool, mutationHeaders, runtimePool } from "./bm013-http-helpers.js";
import { boundedCursorSecret } from "../../apps/web/lib/bounded-cursor";
import { encodePersonalFuelCursor as encodeBoundedCursor, parsePersonalFuelCursor as parseBoundedCursor } from "../../apps/web/lib/personal-fuel-cursor";
const headers={origin:"http://localhost:3100","sec-fetch-site":"same-origin"};
const writes=()=>({...mutationHeaders(randomUUID()),"sec-fetch-site":"same-origin"});
const personal="/api/v1/me/fuel/contributions";
test("BM-020 R1 assignment-based shared View, personal history and mutation denial after shift loss",async({browser})=>{
  const pool=runtimePool(),inspector=inspectionPool(),target=await createHttpTenant(pool,"Synthetic R1 HTTP");
  const location=target.locations[0],root=`/api/v1/locations/${location}/fuel`;
  const employee=await createTenantActor(pool,target,"employee",[location],"r1-a");
  const coworker=await createTenantActor(pool,target,"employee",[location],"r1-b");
  const foreign=await createHttpTenant(pool,"Synthetic R1 foreign");
  const contexts=await Promise.all([target.owner,employee,coworker,foreign.owner].map(a=>actorContext(browser,a)));
  const [owner,a,b,x]=contexts;if(!owner||!a||!b||!x)throw new Error("missing contexts");
  try{
    const config=await (await owner.request.get(`${root}/grades`,{headers})).json() as {items:{id:string;kind:string;label:string;grade_id:string|null}[]};
    const grade=config.items.find(i=>i.kind==="grade"&&i.label==="Regular")?.id??"",tank=config.items.find(i=>i.kind==="tank"&&i.grade_id===grade)?.id??"";
    const now=Math.floor(Date.now()/1000)*1000,start=new Date(now-3600000),end=new Date(now+3600000),occurred=new Date(now).toISOString(),date=occurred.slice(0,10);
    const draft=await createScheduleVersion(pool,{sessionId:target.owner.sessionId,locationId:location,label:"R1 synthetic live",idempotencyKey:randomUUID()});
    const published=await publishScheduleVersion(pool,{sessionId:target.owner.sessionId,scheduleVersionId:draft.scheduleVersionId,expectedScheduleVersion:draft.version,
      assignments:[employee,coworker].map(actor=>({employeeLocationId:actor.employeeLocationIds[0]??"",localDate:start.toISOString().slice(0,10),
        localStartAt:start.toISOString().slice(0,19),localEndAt:end.toISOString().slice(0,19),resolvedStartAt:start.toISOString(),resolvedEndAt:end.toISOString(),
        startUtcOffsetSeconds:0,endUtcOffsetSeconds:0,responsibilities:["operations"],overlapApproved:false})),idempotencyKey:randomUUID()});
    const body={business_date:date,grade_id:grade,tank_id:tank,shift_assignment_id:published.assignmentIds[0],kind:"delivery",gallons:"1.000001",occurred_at:occurred,notes:"PRIVATE synthetic note"};
    const ids:string[]=[];
    for(let version=0;version<3;version++){
      const result=await a.request.post(`${root}/contributions`,{headers:writes(),data:{...body,expected_worksheet_version:version}});
      expect(result.status(),await result.text()).toBe(201);ids.push((await result.json() as {id:string}).id);
    }
    const coworkerSave=await b.request.post(`${root}/contributions`,{headers:writes(),data:{...body,shift_assignment_id:published.assignmentIds[1],expected_worksheet_version:3}});
    expect(coworkerSave.status()).toBe(201);const otherId=(await coworkerSave.json() as {id:string}).id;
    const id=ids[0]??"";
    expect((await a.request.get(`${personal}/${id}`,{headers})).status()).toBe(200);
    await revokeShiftAssignment(pool,{sessionId:target.owner.sessionId,assignmentId:published.assignmentIds[0]??"",expectedAssignmentVersion:1,expectedScheduleVersion:published.version,reason:"Synthetic live loss",idempotencyKey:randomUUID()});
    for(const suffix of ["/grades",`/contributions/${id}`,`/contributions/${id}/revisions`,`?business_date=${date}&grade_id=${grade}&tank_id=${tank}`])
      expect((await a.request.get(root+suffix,{headers})).status()).toBe(200);
    expect((await a.request.get(`${root}?business_date=2020-01-01&grade_id=${grade}&tank_id=${tank}`,{headers})).status()).toBe(404);
    expect((await a.request.get(`/api/v1/locations/${target.locations[1]}/fuel/grades`,{headers})).status()).toBe(404);
    const first=await a.request.get(`${personal}?limit=1`,{headers});expect(first.status(),await first.text()).toBe(200);
    let page=await first.json() as {items:{id:string;version:number;capabilities:{can_correct:boolean}}[];next_cursor:string|null};
    const initialCursor=page.next_cursor;expect(initialCursor).not.toBeNull();const traversed:string[]=[];
    while(true){for(const item of page.items)traversed.push(item.id);if(page.next_cursor===null)break;
      const later=await a.request.get(`${personal}?limit=1&cursor=${page.next_cursor}`,{headers});expect(later.status(),await later.text()).toBe(200);page=await later.json();}
    expect(traversed).toEqual([...ids].sort());expect(new Set(traversed).size).toBe(3);
    for(const url of [`${personal}?limit=1&cursor=${initialCursor}x`,`${personal}?limit=2&cursor=${initialCursor}`,
      ...["actor_id","author_id","membership_id","tenant_id","location_id","support_grant_id","ownership"].map(key=>`${personal}?${key}=${employee.userId}`)])
      expect((await a.request.get(url,{headers})).status()).toBe(400);
    const scope={actorUserId:employee.userId,tenantId:target.tenantId,locationId:"me",supportGrantId:null,
      collection:"personal.fuel.contributions",filter:JSON.stringify([employee.sessionId,null,"1"])};
    const cursorState=parseBoundedCursor(initialCursor??"",boundedCursorSecret(),scope);expect(cursorState).not.toBeNull();
    const oldSnapshot=JSON.parse(cursorState?.snapshot??"{}");oldSnapshot.at=new Date(Date.now()-16*60000).toISOString();
    const expiredCursor=encodeBoundedCursor(boundedCursorSecret(),scope,{lastId:cursorState?.lastId??"",snapshot:JSON.stringify(oldSnapshot)});
    expect((await a.request.get(`${personal}?limit=1&cursor=${expiredCursor}`,{headers})).status()).toBe(400);
    expect((await b.request.get(`${personal}?limit=1&cursor=${initialCursor}`,{headers})).status()).toBe(400);
    for(const context of [b,x])for(const suffix of [id,`${id}/revisions`,randomUUID()])
      expect((await context.request.get(`${personal}/${suffix}`,{headers})).status()).toBe(404);
    for(const suffix of [otherId,`${otherId}/revisions`])expect((await a.request.get(`${personal}/${suffix}`,{headers})).status()).toBe(404);
    for(const mode of [undefined,"READ_ONLY","FULL"] as const){
      const admin=await createSupportActor(pool,inspector,target,{label:"Synthetic R1 support "+(mode??"none"),...(mode===undefined?{}:{mode})});
      const context=await actorContext(browser,admin);try{
        for(const suffix of ["",`/${id}`,`/${id}/revisions`])expect((await context.request.get(personal+suffix,{headers})).status()).toBe(404);
        expect((await context.request.get(root+"/grades",{headers})).status()).toBe(mode===undefined?404:200);
        expect((await context.request.get(`/api/v1/locations/${target.locations[1]}/fuel/grades`,{headers})).status()).toBe(404);
      }finally{await context.close();}
    }
    expect(await (await x.request.get(personal,{headers})).json()).toEqual({items:[],next_cursor:null});
    const detailResponse=await a.request.get(`${personal}/${id}`,{headers});expect(detailResponse.headers()["cache-control"]).toBe("no-store, private");
    const detail=await detailResponse.json() as {version:number;capabilities:{can_correct:boolean;can_cancel:boolean}};
    expect(detail.capabilities).toMatchObject({can_correct:true});
    expect(JSON.stringify(detail)).not.toMatch(/PRIVATE|notes|reason|worksheet|delivery_total|audit|outbox|support/u);
    const command={expected_version:detail.version,gallons:"2",occurred_at:occurred,reason:"PRIVATE synthetic reason"};
    expect((await a.request.post(`/api/v1/locations/${target.locations[1]}/fuel/contributions/${id}/corrections`,{headers:writes(),data:command})).status()).toBe(404);
    expect((await a.request.post(`${root}/contributions/${id}/corrections`,{headers:writes(),data:{...command,author_id:employee.userId}})).status()).toBe(400);
    expect((await a.request.post(`${root}/contributions/${id}/corrections`,{headers:writes(),data:command})).status()).toBe(200);
    expect((await a.request.post(`${root}/contributions`,{headers:writes(),data:{...body,expected_worksheet_version:5}})).status()).toBe(404);
    const historyFirst=await (await a.request.get(`${personal}/${id}/revisions?limit=1`,{headers})).json() as {items:{version:number}[];next_cursor:string};
    expect(historyFirst.items.map(i=>i.version)).toEqual([1]);
    expect((await a.request.post(`${root}/contributions/${id}/cancellation`,{headers:writes(),data:{expected_version:2,reason:"PRIVATE synthetic cancellation"}})).status()).toBe(200);
    const historyNext=await a.request.get(`${personal}/${id}/revisions?limit=1&cursor=${historyFirst.next_cursor}`,{headers});expect(historyNext.status(),await historyNext.text()).toBe(200);
    expect(await historyNext.json()).toMatchObject({items:[{version:2}],next_cursor:null});
    const cancelled=await (await a.request.get(`${personal}/${id}`,{headers})).json();expect(cancelled).toMatchObject({status:"cancelled",capabilities:{can_correct:false,can_cancel:false}});
    expect(JSON.stringify(cancelled)).not.toMatch(/PRIVATE|notes|reason/u);
    await inspector.query("UPDATE bm.fuel_contributions SET first_saved_at=statement_timestamp()-interval '36 hours' WHERE tenant_id=$1 AND id=$2",[target.tenantId,ids[1]]);
    const expired=await (await a.request.get(`${personal}/${ids[1]}`,{headers})).json();expect(expired).toMatchObject({capabilities:{can_correct:false,can_cancel:false}});
    expect((await a.request.post(`${root}/contributions/${ids[1]}/corrections`,{headers:writes(),data:{...command,expected_version:1}})).status()).toBe(404);
    await inspector.query("UPDATE bm.permission_grants SET revoked_at=statement_timestamp(),version=version+1 WHERE tenant_id=$1 AND membership_id=$2",[target.tenantId,employee.membershipId]);
    for(const suffix of ["/grades",`/contributions/${id}`,`/contributions/${id}/revisions`,`?business_date=${date}&grade_id=${grade}&tank_id=${tank}`])
      expect((await a.request.get(root+suffix,{headers})).status()).toBe(404);
    expect((await a.request.get(`${personal}?limit=1&cursor=${initialCursor}`,{headers})).status()).toBe(409);
    expect(await (await a.request.get(personal,{headers})).json()).toEqual({items:[],next_cursor:null});
    expect((await a.request.get(`${personal}/${id}`,{headers})).status()).toBe(404);
    await inspector.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=statement_timestamp(),version=version+1 WHERE tenant_id=$1 AND id=$2",[target.tenantId,employee.membershipId]);
    for(const suffix of ["",`/${id}`,`/${id}/revisions`,`?limit=1&cursor=${initialCursor}`])expect((await a.request.get(personal+suffix,{headers})).status()).toBe(401);
    await inspector.query("UPDATE bm_auth.sessions SET expires_at=statement_timestamp()-interval '1 second' WHERE id=$1",[coworker.sessionId]);
    expect((await b.request.get(personal,{headers})).status()).toBe(401);
  }finally{await Promise.all(contexts.map(c=>c.close()));await Promise.all([pool.end(),inspector.end()]);}
});
