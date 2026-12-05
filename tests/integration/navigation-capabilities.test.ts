import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addTenantMembership, assignLocation, createDatabasePool, provisionIdentity, readNavigationCapabilities } from "@bm/database";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// FX-05 (migration 236): menu capability for Cash and Money transfers uses the canonical cash rule, per location.
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

let t: Awaited<ReturnType<typeof createPosMigrationTenant>>, other: Awaited<ReturnType<typeof createPosMigrationTenant>>;
let managerSession = "", managerMembership = "", employeeSession = "";
async function session(userId: string, tenantId: string): Promise<string> {
  const id = randomUUID();
  await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenantId]);
  return id;
}
async function member(role: "manager" | "employee", locationId: string) {
  const user = await provisionIdentity(pool, { email: `nav-${randomUUID()}@example.invalid`, name: `Nav ${role}`, emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, subjectUserId: user, role, idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, membershipId: membership, locationId, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { membership, sid: await session(user, t.tenantId) };
}
const cash = async (sid: string, ids: readonly string[]) => (await readNavigationCapabilities(pool, sid, ids));

beforeAll(async () => {
  t = await createPosMigrationTenant(pool, `Nav ${randomUUID().slice(0, 6)}`);
  other = await createPosMigrationTenant(pool, `Nav other ${randomUUID().slice(0, 6)}`);
  const manager = await member("manager", t.locations[0]); managerSession = manager.sid; managerMembership = manager.membership;
  employeeSession = (await member("employee", t.locations[0])).sid;
});

describe("navigation capabilities", () => {
  it("gives the owner cash at every location of the business and skips another business's location silently", async () => {
    const result = await cash(t.owner.sessionId, [...t.locations, other.locations[0]]);
    expect(result.cash_session).toBe(true);
    expect(result.items).toEqual(t.locations.map((location_id) => ({ location_id, cash: true })));
  });
  it("gives a manager cash only at the location they manage (A's access does not open B)", async () => {
    expect((await cash(managerSession, [t.locations[0], t.locations[1]])).items).toEqual([{ location_id: t.locations[0], cash: true }, { location_id: t.locations[1], cash: false }]);
  });
  it("follows the owner's manager-off switch", async () => {
    await inspect.query("INSERT INTO bm.cash_recon_manager_off (tenant_id, location_id, membership_id, set_by, set_at) VALUES ($1,$2,$3,$4,clock_timestamp())",
      [t.tenantId, t.locations[0], managerMembership, t.owner.userId]);
    expect((await cash(managerSession, [t.locations[0]])).items).toEqual([{ location_id: t.locations[0], cash: false }]);
    await inspect.query("DELETE FROM bm.cash_recon_manager_off WHERE tenant_id=$1 AND membership_id=$2", [t.tenantId, managerMembership]);
    expect((await cash(managerSession, [t.locations[0]])).items).toEqual([{ location_id: t.locations[0], cash: true }]);
  });
  it("gives employees and unknown sessions nothing", async () => {
    expect((await cash(employeeSession, [t.locations[0]])).items).toEqual([{ location_id: t.locations[0], cash: false }]);
    expect(await cash(randomUUID(), [t.locations[0]])).toEqual({ cash_session: false, items: [] });
  });
  it("refuses an unbounded request", async () => {
    await expect(cash(t.owner.sessionId, Array.from({ length: 51 }, () => randomUUID()))).rejects.toMatchObject({ code: "BM422" });
  });
});
