import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  cancelPayout,
  cancelSafeDrop,
  changeLocationAssignment,
  createDatabasePool,
  createPayout,
  createSafeDrop,
  createTenantFoundation,
  listOwnEntries,
  provisionIdentity,
  provisionTenantPrimaryOwner
} from "@bm/database";
import { withApplicationTransaction } from "../../packages/database/src/pool.js";

if (existsSync(".env")) process.loadEnvFile(".env");
if (process.env.TEST_DATABASE_URL === undefined || process.env.TEST_MIGRATION_DATABASE_URL === undefined) {
  throw new Error("Personal-entry pagination tests require isolated test database URLs.");
}
const runtime = createDatabasePool(process.env.TEST_DATABASE_URL);
const inspector = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL);
afterAll(async () => Promise.all([runtime.end(), inspector.end()]));

async function session(userId: string, tenantId: string): Promise<string> {
  const sessionId = randomUUID();
  await inspector.query(`INSERT INTO bm_auth.sessions
    (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
  [sessionId,userId,randomUUID().replaceAll("-",""),tenantId]);
  return sessionId;
}

async function tenant(label: string) {
  const tenantId=randomUUID(),legalEntityId=randomUUID(),locationId=randomUUID(),ownerId=randomUUID();
  await createTenantFoundation(runtime,{tenantId,legalEntityId,locationId,
    tenantName:`Synthetic ${label} tenant`,legalEntityName:`Synthetic ${label} entity`,
    locationName:`Synthetic ${label} location`,locationType:"gas_station",timezone:"America/New_York",
    currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"04:00:00"});
  await provisionIdentity(runtime,{id:ownerId,email:`${label}-${ownerId}@example.invalid`,
    name:`Synthetic ${label} owner`,emailVerified:true});
  await provisionTenantPrimaryOwner(runtime,tenantId,ownerId);
  return {tenantId,locationId,ownerId,ownerSession:await session(ownerId,tenantId)};
}

type PlanNode = {
  readonly [key: string]: unknown;
  readonly Plans?: readonly PlanNode[];
};
function flatten(node: PlanNode): PlanNode[] {
  return [node,...(node.Plans ?? []).flatMap(flatten)];
}
function planRoot(value: unknown): PlanNode {
  const outer=value as readonly [{Plan:PlanNode}];
  const node=outer[0]?.Plan;
  if(node===undefined)throw new Error("PostgreSQL did not return a JSON plan.");
  return node;
}

describe("P1-GAP-01 representative personal-history pagination",()=>{
  it("keeps representative keyset pages stable, isolated, filtered, and measurably bounded",async()=>{
    const target=await tenant("pagination"),foreign=await tenant("pagination-foreign");
    const employeeId=randomUUID(),coworkerId=randomUUID();
    for(const [id,label] of [[employeeId,"employee"],[coworkerId,"coworker"]] as const){
      await provisionIdentity(runtime,{id,email:`pagination-${label}-${id}@example.invalid`,
        name:`Pagination ${label}`,emailVerified:true});
    }
    const employeeMembershipId=await addTenantMembership(runtime,{tenantId:target.tenantId,
      actorUserId:target.ownerId,subjectUserId:employeeId,role:"employee",idempotencyKey:randomUUID()});
    const coworkerMembershipId=await addTenantMembership(runtime,{tenantId:target.tenantId,
      actorUserId:target.ownerId,subjectUserId:coworkerId,role:"employee",idempotencyKey:randomUUID()});
    const assignmentId=await assignLocation(runtime,{tenantId:target.tenantId,actorUserId:target.ownerId,
      membershipId:employeeMembershipId,locationId:target.locationId,role:"employee",activeFrom:"2020-01-01",
      idempotencyKey:randomUUID()});
    await assignLocation(runtime,{tenantId:target.tenantId,actorUserId:target.ownerId,
      membershipId:coworkerMembershipId,locationId:target.locationId,role:"employee",activeFrom:"2020-01-01",
      idempotencyKey:randomUUID()});
    const employeeSession=await session(employeeId,target.tenantId),coworkerSession=await session(coworkerId,target.tenantId);
    const now=new Date(),prior=new Date(now.getTime()-86_400_000);
    const employeeRecords:{id:string;kind:"safe_drop"|"payout";version:number}[]=[];
    for(let index=0;index<120;index+=1){
      const occurredAt=(index%3===0 ? prior : now).toISOString();
      if(index%2===0){
        const created=await createSafeDrop(runtime,{sessionId:employeeSession,locationId:target.locationId,
          occurredAt,shiftAssignmentId:null,category:index%4===0?"Reg Safe":"Liquid Cash",
          amount:{currency:"USD",minorUnits:String(10_000+index)},pncMachineId:null,evidenceIds:[],
          notes:`Representative Safe Drop ${index}`,idempotencyKey:randomUUID()});
        employeeRecords.push({id:created.id,kind:"safe_drop",version:1});
      }else{
        const created=await createPayout(runtime,{sessionId:employeeSession,locationId:target.locationId,
          occurredAt,shiftAssignmentId:null,method:"Cash",purpose:"Owner Expense",
          amount:{currency:"USD",minorUnits:String(20_000+index)},evidenceIds:[],
          notes:`Representative payout ${index}`,idempotencyKey:randomUUID()});
        employeeRecords.push({id:created.id,kind:"payout",version:1});
      }
    }
    for(let index=0;index<24;index+=1){
      await createSafeDrop(runtime,{sessionId:coworkerSession,locationId:target.locationId,
        occurredAt:now.toISOString(),shiftAssignmentId:null,category:"Reg Safe",
        amount:{currency:"USD",minorUnits:String(30_000+index)},pncMachineId:null,evidenceIds:[],
        notes:`Coworker ${index}`,idempotencyKey:randomUUID()});
    }
    for(let index=0;index<16;index+=1){
      await createPayout(runtime,{sessionId:foreign.ownerSession,locationId:foreign.locationId,
        occurredAt:now.toISOString(),shiftAssignmentId:null,method:"Cash",purpose:"Owner Expense",
        amount:{currency:"USD",minorUnits:String(40_000+index)},evidenceIds:[],
        notes:`Foreign ${index}`,idempotencyKey:randomUUID()});
    }
    for(const [index,item] of employeeRecords.entries()){
      if(index>=12)break;
      if(item.kind==="safe_drop")await cancelSafeDrop(runtime,{sessionId:employeeSession,
        locationId:target.locationId,recordId:item.id,expectedVersion:item.version,
        cancellationReason:`Representative cancellation ${index}`,idempotencyKey:randomUUID()});
      else await cancelPayout(runtime,{sessionId:employeeSession,locationId:target.locationId,
        recordId:item.id,expectedVersion:item.version,cancellationReason:`Representative cancellation ${index}`,
        idempotencyKey:randomUUID()});
    }
    const tied=employeeRecords.slice(20,22);
    expect(tied.map(item=>item.kind).sort()).toEqual(["payout","safe_drop"]);
    const tiedAt="2026-10-01T12:34:56.123456Z";
    const fixture=await inspector.connect();
    try{await fixture.query("BEGIN");
      await fixture.query("ALTER TABLE bm.operation_records DISABLE TRIGGER USER");
      await fixture.query("UPDATE bm.operation_records SET first_saved_at=$1,created_at=$1 WHERE tenant_id=$2 AND id=ANY($3::uuid[])",
        [tiedAt,target.tenantId,tied.map(item=>item.id)]);
      await fixture.query("ALTER TABLE bm.operation_records ENABLE TRIGGER USER");
      await fixture.query("COMMIT");
    }catch(error){await fixture.query("ROLLBACK");throw error;}finally{fixture.release();}
    await changeLocationAssignment(runtime,{tenantId:target.tenantId,actorUserId:target.ownerId,
      assignmentId,role:"employee",status:"inactive",activeFrom:"2020-01-01",expectedVersion:1,
      idempotencyKey:randomUUID()});

    const limit=17,seen:string[]=[],pages:unknown[]=[];
    let continuation:Parameters<typeof listOwnEntries>[1]["continuation"];
    do{
      const page=await listOwnEntries(runtime,{sessionId:employeeSession,status:"all",type:"all",limit,
        ...(continuation===undefined?{}:{continuation})});
      expect(page.items.length).toBeLessThanOrEqual(limit);
      pages.push(page);
      seen.push(...page.items.map(item=>`${item.entry_type}:${item.id}`));
      continuation=page.hasMore&&page.nextKey!==null
        ?{asOf:page.asOf,authorityFence:page.authorityFence,after:page.nextKey}:undefined;
      if(!page.hasMore)break;
    }while(pages.length<20);
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    expect(new Set(seen)).toEqual(new Set(employeeRecords.map(item=>`${item.kind}:${item.id}`)));
    const collect=async(status:"active"|"cancelled"|"all",type:"safe_drop"|"payout"|"all")=>{
      const items:Awaited<ReturnType<typeof listOwnEntries>>["items"][number][]=[];
      let next:Parameters<typeof listOwnEntries>[1]["continuation"];
      do{
        const page=await listOwnEntries(runtime,{sessionId:employeeSession,status,type,limit:100,
          ...(next===undefined?{}:{continuation:next})});
        items.push(...page.items);
        next=page.hasMore&&page.nextKey!==null
          ?{asOf:page.asOf,authorityFence:page.authorityFence,after:page.nextKey}:undefined;
        if(!page.hasMore)break;
      }while(true);
      return items;
    };
    const active=await collect("active","all"),cancelled=await collect("cancelled","all");
    const safeDrops=await collect("all","safe_drop");
    expect(active).toHaveLength(108);
    expect(cancelled).toHaveLength(12);
    expect(safeDrops).toHaveLength(60);
    expect(new Set([...active,...cancelled].map(item=>item.business_date)).size).toBeGreaterThanOrEqual(2);

    const first=await listOwnEntries(runtime,{sessionId:employeeSession,status:"all",type:"all",limit});
    expect(first.nextKey).not.toBeNull();
    const later=await listOwnEntries(runtime,{sessionId:employeeSession,status:"all",type:"all",limit,
      continuation:{asOf:first.asOf,authorityFence:first.authorityFence,
        after:first.nextKey as NonNullable<typeof first.nextKey>}});
    await inspector.query("ANALYZE bm.operation_records");
    await inspector.query("ANALYZE bm.operation_record_revisions");
    const actualPlan=await withApplicationTransaction(runtime,client=>client.query<{"QUERY PLAN":unknown}>(
      `EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON)
       SELECT bm.list_own_entries($1,'all','all',NULL,NULL,NULL,NULL,NULL,$2)`,[employeeSession,limit]));
    const actualLaterPlan=await withApplicationTransaction(runtime,client=>client.query<{"QUERY PLAN":unknown}>(
      `EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON)
       SELECT bm.list_own_entries($1,'all','all',$2,$3,$4,$5,$6,$7)`,
      [employeeSession,first.asOf,first.authorityFence,first.nextKey?.firstSavedAt,
        first.nextKey?.kind,first.nextKey?.recordId,limit]));
    const planSql=`WITH candidate AS (
      SELECT stable.id,stable.kind,stable.first_saved_at,snapshot.id AS revision_id,snapshot.state
      FROM bm.operation_records stable CROSS JOIN LATERAL (
        SELECT revision.id,revision.state FROM bm.operation_record_revisions revision
        WHERE revision.tenant_id=stable.tenant_id AND revision.operation_record_id=stable.id
          AND revision.saved_at<=$5 ORDER BY revision.version DESC LIMIT 1
      ) snapshot
      WHERE stable.tenant_id=$1 AND stable.original_author_kind='tenant_membership'
        AND stable.original_author_id=$2 AND stable.kind IN ('safe_drop','payout')
        AND ($6::text='all' OR snapshot.state=$6)
        AND ($7::text='all' OR stable.kind=$7)
        AND ($8::uuid IS NULL OR (stable.first_saved_at,stable.kind,stable.id)<($9::timestamptz,$10::text,$8::uuid))
        AND COALESCE((bm.resolve_personal_operations_authority($1,$3,$2,'employee',stable.location_id,
          'view',ARRAY['operations.*']::text[],statement_timestamp())->>'allowed')::boolean,false)
      ORDER BY stable.first_saved_at DESC,stable.kind DESC,stable.id DESC LIMIT $4+1)
      SELECT * FROM candidate ORDER BY first_saved_at DESC,kind DESC,id DESC`;
    const explain=async(after:typeof first.nextKey,status="all",type="all")=>{
      const result=await inspector.query<{"QUERY PLAN":unknown}>(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${planSql}`,
        [target.tenantId,employeeMembershipId,employeeId,limit,first.asOf,status,type,after?.recordId??null,
          after?.firstSavedAt??null,after?.kind??null]);
      return planRoot(result.rows[0]?.["QUERY PLAN"]);
    };
    const firstPlan=await explain(null),laterPlan=await explain(first.nextKey);
    const firstNodes=flatten(firstPlan),laterNodes=flatten(laterPlan);
    const indexes=[...firstNodes,...laterNodes].map(node=>node["Index Name"]).filter(Boolean);
    const planNodes=[...firstNodes,...laterNodes];
    expect(Number(firstPlan["Actual Rows"])).toBeLessThanOrEqual(limit+1);
    expect(Number(laterPlan["Actual Rows"])).toBeLessThanOrEqual(limit+1);
    expect(indexes).toContain("operation_records_original_author_idx");
    expect(planNodes.some(node=>["Index Scan","Bitmap Index Scan"].includes(String(node["Node Type"])))).toBe(true);
    expect(planNodes.filter(node=>["Materialize","Memoize"].includes(String(node["Node Type"])))).toHaveLength(0);
    for(const node of planNodes.filter(node=>node["Node Type"]==="Sort")){
      expect(node["Sort Method"]).toBe("top-N heapsort");
      expect(Number(node["Actual Rows"])).toBeLessThanOrEqual(limit+1);
    }
    expect(Number(planRoot(actualPlan.rows[0]?.["QUERY PLAN"])["Actual Rows"])).toBe(1);
    expect(Number(planRoot(actualLaterPlan.rows[0]?.["QUERY PLAN"])["Actual Rows"])).toBe(1);
    expect(new Set([...first.items,...later.items].map(item=>`${item.entry_type}:${item.id}`)).size)
      .toBe(first.items.length+later.items.length);
    const summarize=(nodes:readonly PlanNode[])=>({
      nodes:[...new Set(nodes.map(node=>String(node["Node Type"])))],
      indexes:[...new Set(nodes.map(node=>String(node["Index Name"]??"")).filter(Boolean))],
      sorts:nodes.filter(node=>node["Node Type"]==="Sort").map(node=>({method:node["Sort Method"],
        space_kb:node["Sort Space Used"],rows:node["Actual Rows"]})),
      materialization:nodes.filter(node=>["Materialize","Memoize"].includes(String(node["Node Type"]))).length,
      maximum_node_rows:Math.max(...nodes.map(node=>Number(node["Actual Rows"]??0))),
      rows_removed:nodes.reduce((sum,node)=>sum+Number(node["Rows Removed by Filter"]??0),0),
      shared_hits:nodes.reduce((sum,node)=>sum+Number(node["Shared Hit Blocks"]??0),0)
    });
    console.info("P1-GAP-01 representative query plans",JSON.stringify({first:summarize(firstNodes),
      later:summarize(laterNodes)}));
  });
});
