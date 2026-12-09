import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, cancelOwnUnscheduledWork, cancelUnscheduledWork,
  createDatabasePool, createTenantFoundation, delegatePermission, getOwnUnscheduledWork,
  getReviewableUnscheduledWork, listOwnUnscheduledWork, provisionIdentity,
  provisionTenantPrimaryOwner, reviewUnscheduledWork, submitOwnUnscheduledWork
} from "@bm/database";

if (existsSync(".env")) process.loadEnvFile(".env");
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (!runtimeUrl || !migrationUrl) throw new Error("Cancellation note tests require isolated test URLs.");
const runtime = createDatabasePool(runtimeUrl), inspector = createDatabasePool(migrationUrl);
const tenant = randomUUID(), location = randomUUID();
interface Actor { user: string; member: string; assignment: string; session: string }
let owner: string, ownerSession: string, employee: Actor, other: Actor, manager: Actor, sequence = 0;
async function session(user: string) {
  const id = randomUUID();
  await inspector.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`, [id,user,randomUUID().replaceAll("-", ""),tenant]);
  return id;
}
async function person(role: "employee" | "manager"): Promise<Actor> {
  const user = await provisionIdentity(runtime,{email:`cancel-note-${randomUUID()}@example.test`,name:`Synthetic ${role}`,emailVerified:true});
  const member = await addTenantMembership(runtime,{tenantId:tenant,actorUserId:owner,subjectUserId:user,role,idempotencyKey:randomUUID()});
  const assignment = await assignLocation(runtime,{tenantId:tenant,actorUserId:owner,membershipId:member,locationId:location,role,activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
  return { user,member,assignment,session:await session(user) };
}
async function inspect(sql: string, values: readonly unknown[]) {
  const client = await inspector.connect();
  try {
    await client.query("BEGIN; SET LOCAL ROLE bm_queue_executor");
    await client.query("SELECT set_config('app.tenant_id',$1,true)",[tenant]);
    const result = await client.query(sql,[...values]); await client.query("COMMIT"); return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
async function work(actor = employee) {
  const starts = Math.floor(Date.now()/60000)*60000-10*3600000+(sequence++)*30*60000;
  return submitOwnUnscheduledWork(runtime,{sessionId:actor.session,employeeLocationId:actor.assignment,
    startsAt:new Date(starts).toISOString(),endsAt:new Date(starts+20*60000).toISOString(),breaks:[],
    reason:"Original synthetic work reason",idempotencyKey:randomUUID()});
}
const cancel = (id: string, version: number, notes?: string) => ({sessionId:employee.session,exceptionId:id,
  expectedVersion:version,idempotencyKey:randomUUID(),...(notes===undefined?{}:{notes})});
async function revisions(id: string) {
  return (await inspect(`SELECT version,reason,cancellation_notes,actor_user_id,state,change,command_id::text,
    predecessor_revision_id::text FROM bm.unscheduled_work_revisions WHERE tenant_id=$1 AND unscheduled_work_id=$2 ORDER BY version`,[tenant,id])).rows;
}
beforeAll(async () => {
  await createTenantFoundation(runtime,{tenantId:tenant,legalEntityId:randomUUID(),locationId:location,
    tenantName:"Synthetic cancellation notes",legalEntityName:"Synthetic LLC",locationName:"Synthetic store",
    locationType:"gas_station",timezone:"UTC",currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"00:00:00"});
  owner = await provisionIdentity(runtime,{email:`cancel-owner-${randomUUID()}@example.test`,name:"Synthetic owner",emailVerified:true});
  await provisionTenantPrimaryOwner(runtime,tenant,owner); ownerSession = await session(owner);
  employee = await person("employee"); other = await person("employee"); manager = await person("manager");
  await delegatePermission(runtime,{tenantId:tenant,actorUserId:owner,subjectMembershipId:manager.member,
    grant:{locationId:location,feature:"operations",actions:["view","cancel"],fields:["operations.*","payroll"],canDelegate:false},idempotencyKey:randomUUID()});
});
afterAll(async () => { await runtime.end(); await inspector.end(); });

describe("FX-06 unscheduled work cancellation preserves distinct notes", () => {
  it("keeps the exact own cancellation note separate from the original reason and attributes the immutable revision", async () => {
    const original = await work(), notes = "  Synthetic cancellation\nملاحظة distinct  ";
    expect(original.cancellation_notes).toBeNull();
    const receipt = await cancelOwnUnscheduledWork(runtime,cancel(original.id,original.version,notes));
    expect(receipt).toMatchObject({id:original.id,version:2,status:"cancelled"});
    const detail = await getOwnUnscheduledWork(runtime,{sessionId:employee.session,exceptionId:original.id});
    expect(detail).toMatchObject({reason:original.reason,cancellation_notes:notes,version:2,state:"cancelled",original_author_id:employee.member});
    expect((await listOwnUnscheduledWork(runtime,{sessionId:employee.session})).items.find(row=>row.id===original.id)?.cancellation_notes).toBe(notes);
    const history = await revisions(original.id);
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({reason:original.reason,cancellation_notes:null,actor_user_id:employee.user,state:"pending"});
    expect(history[1]).toMatchObject({reason:original.reason,cancellation_notes:notes,actor_user_id:employee.user,state:"cancelled",change:"cancelled",command_id:receipt.request_id});
    expect(history[1]?.predecessor_revision_id).toEqual(expect.any(String));
    const audit = await inspect(`SELECT details FROM bm.audit_events WHERE tenant_id=$1 AND record_id=$2 AND action='workforce.unscheduled_work.cancelled'`,[tenant,original.id]);
    expect(audit.rows).toHaveLength(1); expect(audit.rows[0]?.details.revision_id).toEqual(expect.any(String));
    expect(JSON.stringify(audit.rows)).not.toContain(notes);
    expect(await getOwnUnscheduledWork(runtime,{sessionId:other.session,exceptionId:original.id})).toBeNull();
  });
  it("retains the same separate note when an authorized delegated manager cancels another person's pending work", async () => {
    const original = await work(), notes = "Synthetic manager cancellation";
    await cancelUnscheduledWork(runtime,{sessionId:manager.session,exceptionId:original.id,expectedVersion:1,notes,idempotencyKey:randomUUID()});
    expect(await getReviewableUnscheduledWork(runtime,{sessionId:manager.session,exceptionId:original.id})).toMatchObject({reason:original.reason,cancellation_notes:notes,state:"cancelled"});
    expect((await revisions(original.id))[1]).toMatchObject({actor_user_id:manager.user,reason:original.reason,cancellation_notes:notes});
  });
  it("preserves approved work provenance and its linked canceled time log", async () => {
    const original = await work();
    const approved = await reviewUnscheduledWork(runtime,{sessionId:ownerSession,exceptionId:original.id,expectedVersion:1,decision:"approve",notes:"Review explanation",idempotencyKey:randomUUID()});
    const notes = "Synthetic approved work cancellation";
    await cancelUnscheduledWork(runtime,{sessionId:ownerSession,exceptionId:original.id,expectedVersion:approved.version,notes,idempotencyKey:randomUUID()});
    const history = await revisions(original.id);
    expect(history).toHaveLength(3); expect(history[1]?.cancellation_notes).toBeNull();
    expect(history[2]).toMatchObject({actor_user_id:owner,reason:original.reason,cancellation_notes:notes,state:"cancelled"});
    expect((await inspect("SELECT current_state,current_version FROM bm.time_logs WHERE tenant_id=$1 AND id=$2",[tenant,approved.approved_time_log_id])).rows[0]).toMatchObject({current_state:"cancelled",current_version:2});
  });
  it("converges concurrent same-intent retries and refuses changed notes without another revision", async () => {
    const original = await work(), input = cancel(original.id,1,"Original accepted cancellation");
    const [a,b] = await Promise.all([cancelOwnUnscheduledWork(runtime,input),cancelOwnUnscheduledWork(runtime,input)]);
    expect(a).toEqual(b);
    await expect(cancelOwnUnscheduledWork(runtime,{...input,notes:"Changed intent"})).rejects.toMatchObject({conflictKind:"IDEMPOTENCY_CONFLICT"});
    expect((await revisions(original.id))).toHaveLength(2);
    expect((await revisions(original.id))[1]?.cancellation_notes).toBe(input.notes);
  });
  it("retains one exact winning note for two concurrent different intents sharing a key", async () => {
    const original = await work(), a = cancel(original.id,1,"Concurrent cancellation A"), b = {...a,notes:"Concurrent cancellation B"};
    const outcomes = await Promise.allSettled([cancelOwnUnscheduledWork(runtime,a),cancelOwnUnscheduledWork(runtime,b)]);
    expect(outcomes.filter(row=>row.status==="fulfilled")).toHaveLength(1);
    const refused = outcomes.find(row=>row.status==="rejected");
    expect(refused?.status==="rejected"?refused.reason:null).toMatchObject({conflictKind:"IDEMPOTENCY_CONFLICT"});
    const history = await revisions(original.id); expect(history).toHaveLength(2);
    expect([a.notes,b.notes]).toContain(history[1]?.cancellation_notes);
  });
  it("keeps omitted and empty-note retries compatible with the existing original-command hash", async () => {
    const original = await work(), input = cancel(original.id,1);
    const receipt = await cancelOwnUnscheduledWork(runtime,input);
    expect(await cancelOwnUnscheduledWork(runtime,{...input,notes:""})).toEqual(receipt);
    expect((await revisions(original.id))[1]?.cancellation_notes).toBeNull();
    await expect(cancelOwnUnscheduledWork(runtime,{...input,notes:"New note on old intent"})).rejects.toMatchObject({conflictKind:"IDEMPOTENCY_CONFLICT"});
  });
  it("rechecks ordinary current author authority on original-command replay after logout", async () => {
    const actor = await person("employee"), original = await work(actor);
    const input = {...cancel(original.id,1,"Note preserved after logout"),sessionId:actor.session};
    await cancelOwnUnscheduledWork(runtime,input); const before = await revisions(original.id);
    await inspector.query("DELETE FROM bm_auth.sessions WHERE id=$1 AND user_id=$2",[actor.session,actor.user]);
    await expect(cancelOwnUnscheduledWork(runtime,input)).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await revisions(original.id)).toEqual(before);
  });
});
