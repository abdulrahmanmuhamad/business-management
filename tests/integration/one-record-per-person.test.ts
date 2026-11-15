import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, createDatabasePool, createTenantFoundation, listOwnEmployeeLocationsBridge, provisionIdentity,
  provisionTenantPrimaryOwner, readMyHours, readMyPay, readTeamHours, readTeamPay
} from "@bm/database";

// Owner, 15 Nov 2026: a person with an ended duplicate work record at a place showed twice on Hours and Pay.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerSession = "", workerSession = "", active = "", ended = "";
const today = new Date().toISOString().slice(0, 10);
const monday = (() => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); })();

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic one record", legalEntityName: "Synthetic entity",
    locationName: "Synthetic station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const owner = await provisionIdentity(pool, { email: `one-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, owner);
  ownerSession = await session(owner);
  const user = await provisionIdentity(pool, { email: `one-worker-${randomUUID()}@example.test`, name: "Synthetic twice", emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: tenant, actorUserId: owner, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z' WHERE tenant_id=$1 AND id=$2", [tenant, membership]);
  active = await assignLocation(pool, { tenantId: tenant, actorUserId: owner, membershipId: membership, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  ended = randomUUID();
  const client = await inspect.connect();
  try {
    await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_queue_executor"); await client.query("SET CONSTRAINTS ALL DEFERRED");
    await client.query(`INSERT INTO bm.employee_location_assignments (tenant_id,id,employee_membership_id,location_id,location_role,status,active_from,active_until)
      VALUES ($1,$2,$3,$4,'employee','inactive','2019-01-01','2019-12-31')`, [tenant, ended, membership, location]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  workerSession = await session(user);
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("one row per person per place", () => {
  it("knows the active record is the one that counts and groups both", async () => {
    const rows = (await inspect.query<{ a: boolean; e: boolean; g: string[] }>(
      "SELECT bm.record_is_primary($1,$2) AS a, bm.record_is_primary($1,$3) AS e, bm.record_group($1,$2) AS g", [tenant, active, ended])).rows[0];
    expect(rows?.a).toBe(true); expect(rows?.e).toBe(false); expect([...(rows?.g ?? [])].sort()).toEqual([active, ended].sort());
  });
  it("Team pay lists the person once", async () => {
    const pay = await readTeamPay(pool, { sessionId: ownerSession, locationId: null, mode: "current", from: monday, through: today });
    const mine = pay.rows.filter((row) => row.name === "Synthetic twice");
    expect(mine).toHaveLength(1); expect(mine[0]?.employee_location_id).toBe(active);
  });
  it("Team hours lists the person at most once", async () => {
    const hours = await readTeamHours(pool, { sessionId: ownerSession, locationId: null, weekStart: monday });
    expect(hours.people.filter((p) => p.name === "Synthetic twice").length).toBeLessThanOrEqual(1);
    expect(hours.people.some((p) => p.employee_location_id === ended)).toBe(false);
  });
  it("the employee sees one place on My pay, My hours and the advance form", async () => {
    expect((await readMyPay(pool, { sessionId: workerSession })).items).toHaveLength(1);
    expect((await readMyHours(pool, { sessionId: workerSession, weekStart: monday })).people.filter((p) => p.employee_location_id === ended)).toHaveLength(0);
    const own = await listOwnEmployeeLocationsBridge(pool, { sessionId: workerSession, limit: 50, cursor: null } as never);
    expect(own.items.filter((item) => item.location_id === location)).toHaveLength(1);
  });
});
