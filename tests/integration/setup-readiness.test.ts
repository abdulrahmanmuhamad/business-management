import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addTenantMembership, assignLocation, createDatabasePool, provisionIdentity, readSetupReadiness, type LocationReadiness } from "@bm/database";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// FX-08 (migration 238): readiness comes from the saved configuration, per viewer scope, bounded to one read.
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

let t: Awaited<ReturnType<typeof createPosMigrationTenant>>, other: Awaited<ReturnType<typeof createPosMigrationTenant>>;
let gas = "", restaurant = "", managerSession = "", employeeSession = "", employeeAssignment = "";
async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), t.tenantId]);
  return id;
}
async function person(role: "manager" | "employee", locationId: string) {
  const user = await provisionIdentity(pool, { email: `ready-${randomUUID()}@example.invalid`, name: `Ready ${role}`, emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, subjectUserId: user, role, idempotencyKey: randomUUID() });
  const assignment = await assignLocation(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, membershipId: membership, locationId, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { sid: await session(user), assignment };
}
const of = async (sid: string, ids: readonly string[]) => (await readSetupReadiness(pool, sid, ids)).items;
const one = async (sid: string, id: string): Promise<LocationReadiness> => { const [item] = await of(sid, [id]); if (item === undefined) throw new Error("missing"); return item; };
const state = (item: LocationReadiness, code: string) => item.checks.find((check) => check.code === code)?.state;

beforeAll(async () => {
  t = await createPosMigrationTenant(pool, `Ready ${randomUUID().slice(0, 6)}`);
  other = await createPosMigrationTenant(pool, `Ready other ${randomUUID().slice(0, 6)}`);
  gas = t.locations[0]; restaurant = t.locations[2];
});

describe("location setup readiness", () => {
  it("starts as Draft and never calls a new gas station Ready; a restaurant has no gas-only checks", async () => {
    const [first, third] = [await one(t.owner.sessionId, gas), await one(t.owner.sessionId, restaurant)];
    expect(first).toMatchObject({ status: "draft", version: 1 });
    expect(state(first, "pnc_safe")).toBe("missing");
    expect(third.checks.map((check) => check.code)).toEqual(["legal_identity", "calendar", "staff"]);
  });
  it("needs the PNC safe and Site Name, people, a pay schedule and every rate before Ready", async () => {
    const safe = randomUUID();
    await inspect.query("INSERT INTO bm.pnc_machines (tenant_id,id,location_id,label,active_from) VALUES ($1,$2,$3,'PNC safe',clock_timestamp()-interval '1 day')", [t.tenantId, safe, gas]);
    let item = await one(t.owner.sessionId, gas);
    expect(item.status).toBe("setup_needed");
    expect(state(item, "pnc_site_name")).toBe("missing");
    await inspect.query(`INSERT INTO bm.pnc_source_revisions (tenant_id,location_id,version,machine_id,machine_version,printed_identifier,allow_missing_identifier,approved_by,approval_note,recorded_at)
      VALUES ($1,$2,1,$3,1,'SITE_12',false,$4,'Synthetic mapping',clock_timestamp())`, [t.tenantId, gas, safe, t.owner.userId]);
    await inspect.query("INSERT INTO bm.pnc_site_settings (tenant_id,location_id,site_name,source_version) VALUES ($1,$2,'SITE_12',1)", [t.tenantId, gas]);
    const employee = await person("employee", gas); employeeSession = employee.sid; employeeAssignment = employee.assignment;
    item = await one(t.owner.sessionId, gas);
    expect([item.status, state(item, "staff"), state(item, "pay_schedule"), state(item, "pay_rates")]).toEqual(["setup_needed", "ok", "missing", "missing"]);
    expect(item.checks.find((check) => check.code === "pay_rates")?.count).toBe(1);
    await inspect.query("INSERT INTO bm.location_pay_settings (tenant_id,location_id,default_frequency,default_pay_weekday,updated_by) VALUES ($1,$2,'weekly',5,$3)", [t.tenantId, gas, t.owner.userId]);
    await inspect.query("INSERT INTO bm.pay_rates (tenant_id,id,location_id,employee_location_assignment_id,hourly_rate,effective_from,created_by) VALUES ($1,$2,$3,$4,15,'2020-01-01',$5)",
      [t.tenantId, randomUUID(), gas, employeeAssignment, t.owner.userId]);
    expect((await one(t.owner.sessionId, gas)).status).toBe("ready");
  });
  it("calls two active PNC safes ambiguous, not Ready", async () => {
    const second = randomUUID();
    await inspect.query("INSERT INTO bm.pnc_machines (tenant_id,id,location_id,label,active_from) VALUES ($1,$2,$3,'Second safe',clock_timestamp()-interval '1 hour')", [t.tenantId, second, gas]);
    const item = await one(t.owner.sessionId, gas);
    expect([item.status, state(item, "pnc_safe")]).toEqual(["setup_needed", "ambiguous"]);
    await inspect.query("UPDATE bm.pnc_machines SET active_until=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [t.tenantId, second]);
    expect((await one(t.owner.sessionId, gas)).status).toBe("ready");
  });
  it("gives a manager no private pay detail, an employee nothing, and skips another business's location", async () => {
    managerSession = (await person("manager", gas)).sid;
    const managerView = await one(managerSession, gas);
    expect([state(managerView, "pay_schedule"), state(managerView, "pay_rates")]).toEqual(["redacted", "redacted"]);
    expect(JSON.stringify(managerView)).not.toMatch(/"count"|hourly/u);
    expect(await of(managerSession, [t.locations[1]])).toEqual([]);
    expect(await of(employeeSession, [gas])).toEqual([]);
    expect(await of(t.owner.sessionId, [other.locations[0]])).toEqual([]);
  });
  it("answers a whole seven-location list in one bounded call and refuses more than 50", async () => {
    expect((await of(t.owner.sessionId, t.locations)).map((item) => item.location_id).sort()).toEqual([...t.locations].sort());
    await expect(of(t.owner.sessionId, Array.from({ length: 51 }, () => randomUUID()))).rejects.toMatchObject({ code: "BM422" });
  });
});
