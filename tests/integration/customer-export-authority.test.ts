import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as db from "@bm/database";
import type * as PosRenderer from "../../apps/web/lib/pos-report-export";

const services = vi.hoisted(() => ({ pool: undefined as unknown, context: vi.fn(), render: vi.fn() }));
vi.mock("../../apps/web/lib/server-context", () => ({ policyPool: () => services.pool, authenticatedContext: services.context }));
vi.mock("../../apps/web/lib/pos-report-export", async () => ({
  ...await vi.importActual<typeof PosRenderer>("../../apps/web/lib/pos-report-export"),
  posReportXlsx: services.render
}));
import { posReportExportGET } from "../../apps/web/lib/pos-day-routes";
import { reportDownloadGET } from "../../apps/web/lib/report-download-route";

if (existsSync(".env")) process.loadEnvFile(".env");
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL, workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (!runtimeUrl || !migrationUrl || !workerUrl) throw new Error("Export authority tests require isolated database roles.");
const runtime = db.createDatabasePool(runtimeUrl), inspector = db.createDatabasePool(migrationUrl), worker = db.createDatabasePool(workerUrl);
services.pool = runtime;
interface Actor { readonly userId: string; readonly sessionId: string; readonly tenantId: string }
async function session(userId: string, tenantId: string): Promise<Actor> {
  const sessionId = randomUUID();
  await inspector.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`, [sessionId,userId,randomUUID(),tenantId]);
  return { sessionId, userId, tenantId };
}
async function customer() {
  const tenantId = randomUUID(), locationId = randomUUID();
  await db.createTenantFoundation(runtime, { tenantId, locationId, legalEntityId: randomUUID(), tenantName: `Export authority ${tenantId}`,
    legalEntityName: "Synthetic LLC", locationName: "Synthetic gas station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2,
    businessDayCutoff: "00:00:00", pncWindowCutoff: "22:00:00" });
  const userId = await db.provisionIdentity(runtime, { email: `${randomUUID()}@example.test`, name: "Synthetic export owner", emailVerified: true });
  await db.provisionTenantPrimaryOwner(runtime, tenantId, userId);
  return { tenantId, locationId, owner: await session(userId,tenantId) };
}
async function member(t: Awaited<ReturnType<typeof customer>>, role: "manager" | "employee") {
  const userId = await db.provisionIdentity(runtime, { email: `${randomUUID()}@example.test`, name: "Synthetic export member", emailVerified: true });
  const membershipId = await db.addTenantMembership(runtime, { tenantId: t.tenantId, actorUserId: t.owner.userId, subjectUserId: userId, role, idempotencyKey: randomUUID() });
  await db.assignLocation(runtime, { tenantId: t.tenantId, actorUserId: t.owner.userId, membershipId, locationId: t.locationId, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  let exportGrant = "";
  if (role === "manager") for (const feature of ["operations", "financial_reports"] as const) {
    const grantId = await db.delegatePermission(runtime, { tenantId: t.tenantId, actorUserId: t.owner.userId, subjectMembershipId: membershipId,
      grant: { locationId: t.locationId, feature, actions: ["view", "export"], fields: [feature === "operations" ? "operations.*" : "reports.*"], canDelegate: false }, idempotencyKey: randomUUID() });
    if (feature === "financial_reports") exportGrant = grantId;
  }
  return { ...await session(userId,t.tenantId), exportGrant };
}
function act(actor: Actor) {
  services.context.mockImplementation(async () => ({
    session: { session: { id: actor.sessionId, expiresAt: new Date(Date.now()+3_600_000) }, user: { id: actor.userId } },
    policy: await db.resolvePolicyContext(runtime,actor.userId,{selectedTenantId:actor.tenantId})
  }));
}
function request(path: string) {
  return new Request(`http://localhost:3000/api/v1/${path}`, { headers: { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" } });
}
function posRequest(locationId: string) {
  return request(`locations/${locationId}/pos/report/export?kind=sales&from=2026-12-01&through=2026-12-01&format=xlsx`);
}
const used = async (actor: Actor) => (await db.readCustomerUsage(runtime,actor.sessionId)).items.find(x=>x.resource==="exports")?.used_units;
beforeEach(() => { services.context.mockReset(); services.render.mockReset().mockResolvedValue(Buffer.from("synthetic private export")); process.env.BETTER_AUTH_URL = "http://localhost:3000"; });
afterAll(async () => { await runtime.end(); await inspector.end(); await worker.end(); });

describe("customer export canonical authority during preparation and transfer", () => {
  it("does not consume an owner's allowance for a denied report request", async () => {
    const t = await customer(), employee = await member(t,"employee");
    const receipt = await db.requestOperationalReport(runtime,{sessionId:t.owner.sessionId,command:{location_ids:[t.locationId],period:"daily",from_date:"2026-12-01",through_date:"2026-12-01",format:"json"},idempotencyKey:randomUUID()});
    expect(await db.processOneOperationalReport(worker)).toMatchObject({status:"succeeded"});
    const report = await db.readOperationalReport<{report_id:string}>(runtime,{sessionId:t.owner.sessionId,kind:"status",id:receipt.operation_id});
    act(employee); const response = await reportDownloadGET(request(`reports/${report.report_id}/download?format=csv`),{params:Promise.resolve({reportId:report.report_id})});
    expect(response.status).toBe(404); expect(await used(t.owner)).toBe("0");
  });
  it("refuses the file when a real export grant is revoked while rendering is held", async () => {
    const t = await customer(), manager = await member(t,"manager"); act(manager);
    let entered = () => {}, release = () => {};
    const started = new Promise<void>(resolve => { entered = resolve; }), hold = new Promise<void>(resolve => { release = resolve; });
    services.render.mockImplementation(async () => { entered(); await hold; return Buffer.from("must not leave after revocation"); });
    const pending = posReportExportGET(posRequest(t.locationId),{params:Promise.resolve({locationId:t.locationId})});
    const early = await Promise.race([started.then(()=>null),pending]);
    expect(early, "Fixture must expose the authorized renderer before revocation").toBe(null);
    try {
      await db.revokePermission(runtime,{tenantId:t.tenantId,actorUserId:t.owner.userId,grantId:manager.exportGrant,expectedVersion:1,idempotencyKey:randomUUID()});
    } finally { release(); }
    const response = await pending; expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("must not leave"); expect(await used(t.owner)).toBe("1");
  });
  it("rechecks a real field grant before the first byte even after a successful response was prepared", async () => {
    const t = await customer(), manager = await member(t,"manager"); act(manager);
    const forged = posRequest(t.locationId); forged.headers.delete("origin"); forged.headers.delete("sec-fetch-site"); forged.headers.set("x-mobile","true");
    const denied = await posReportExportGET(forged,{params:Promise.resolve({locationId:t.locationId})});
    await denied.body?.cancel(); expect(denied.status).toBe(403);
    expect(await used(t.owner)).toBe("0"); expect(services.render).not.toHaveBeenCalled();
    const authorized = posRequest(t.locationId); authorized.headers.set("x-user-id",t.owner.userId);
    const response = await posReportExportGET(authorized,{params:Promise.resolve({locationId:t.locationId})});
    expect(response.status).toBe(200); expect(services.render).toHaveBeenCalledTimes(1);
    expect((await inspector.query("SELECT actor_user_id FROM bm.customer_budget_reservations WHERE tenant_id=$1 AND resource='exports'",[t.tenantId])).rows)
      .toEqual([{actor_user_id:manager.userId}]);
    await db.revokePermission(runtime,{tenantId:t.tenantId,actorUserId:t.owner.userId,grantId:manager.exportGrant,expectedVersion:1,idempotencyKey:randomUUID()});
    await expect(response.text()).rejects.toMatchObject({kind:"lease_lost"});
    const lease = await db.acquireCustomerExportLease(runtime,{sessionId:t.owner.sessionId,idempotencyKey:randomUUID()});
    expect(lease.allowed).toBe(true);
    if(lease.allowed)await db.releaseCustomerExportLease(runtime,{sessionId:t.owner.sessionId,leaseId:lease.lease_id,leaseToken:lease.lease_token});
  });
});
