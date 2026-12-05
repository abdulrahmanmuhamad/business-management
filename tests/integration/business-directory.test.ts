import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addTenantMembership, createDatabasePool, provisionIdentity, readBusinessDirectory, selectSessionBusiness } from "@bm/database";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// FX-04 (migration 235): businesses by name for the person's own active memberships only; selection rechecks and locks
// the membership so a removed membership can never be activated, including a removal racing the switch.
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

let a: Awaited<ReturnType<typeof createPosMigrationTenant>>, b: Awaited<ReturnType<typeof createPosMigrationTenant>>, unrelated: Awaited<ReturnType<typeof createPosMigrationTenant>>;
let person = "", personSession = "", membershipInB = "";
const tag = randomUUID().slice(0, 6);

async function session(userId: string, tenantId: string | null): Promise<string> {
  const id = randomUUID();
  await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenantId]);
  return id;
}

beforeAll(async () => {
  a = await createPosMigrationTenant(pool, `Directory A ${tag}`);
  b = await createPosMigrationTenant(pool, `Directory B ${tag}`);
  unrelated = await createPosMigrationTenant(pool, `Directory Unrelated ${tag}`);
  // The same person (one email) is a partner in A and an employee in B; never a member of the unrelated business.
  person = await provisionIdentity(pool, { email: `directory-${randomUUID()}@example.invalid`, name: "Same person", emailVerified: true });
  await addTenantMembership(pool, { tenantId: a.tenantId, actorUserId: a.owner.userId, subjectUserId: person, role: "partner", idempotencyKey: randomUUID() });
  membershipInB = await addTenantMembership(pool, { tenantId: b.tenantId, actorUserId: b.owner.userId, subjectUserId: person, role: "employee", idempotencyKey: randomUUID() });
  personSession = await session(person, a.tenantId);
});

describe("business directory", () => {
  it("lists the person's businesses by name with each role, and never an unrelated business", async () => {
    const items = await readBusinessDirectory(pool, personSession);
    expect(items.map((item) => [item.tenant_id, item.name, item.role])).toEqual([
      [a.tenantId, `Directory A ${tag} tenant`, "partner"], [b.tenantId, `Directory B ${tag} tenant`, "employee"]]);
    expect(JSON.stringify(items)).not.toContain(unrelated.tenantId);
    expect(JSON.stringify(items)).not.toContain("Unrelated");
  });
  it("leaves the transaction's tenant context as it found it", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN; SET LOCAL ROLE bm_app");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [unrelated.tenantId]);
      await client.query("SELECT bm.business_directory($1)", [personSession]);
      expect((await client.query("SELECT current_setting('app.tenant_id', true) AS t")).rows[0]?.t).toBe(unrelated.tenantId);
    } finally { await client.query("ROLLBACK"); client.release(); }
  });
  it("refuses an unknown or expired session", async () => {
    await expect(readBusinessDirectory(pool, randomUUID())).rejects.toMatchObject({ code: "BM404" });
  });
});

describe("business selection", () => {
  it("selects a business the person belongs to and refuses one they do not", async () => {
    await selectSessionBusiness(pool, personSession, b.tenantId);
    expect((await inspect.query("SELECT selected_tenant_id FROM bm_auth.sessions WHERE id=$1", [personSession])).rows[0]?.selected_tenant_id).toBe(b.tenantId);
    await expect(selectSessionBusiness(pool, personSession, unrelated.tenantId)).rejects.toMatchObject({ code: "BM404" });
    expect((await inspect.query("SELECT selected_tenant_id FROM bm_auth.sessions WHERE id=$1", [personSession])).rows[0]?.selected_tenant_id).toBe(b.tenantId);
  });
  it("cannot activate a membership whose removal commits while the switch waits (controlled lock barrier)", async () => {
    await selectSessionBusiness(pool, personSession, a.tenantId);
    const remover = await inspect.connect();
    try {
      await remover.query("BEGIN");
      await remover.query("UPDATE bm.tenant_memberships SET status='revoked', revoked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [b.tenantId, membershipInB]);
      let settled = false;
      const switching = selectSessionBusiness(pool, personSession, b.tenantId).finally(() => { settled = true; });
      switching.catch(() => undefined);
      // The switch is blocked on the membership row lock held by the uncommitted removal (observed in pg_locks).
      await expect.poll(async () => (await inspect.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted")).rows[0]?.n, { timeout: 5_000 }).toBeGreaterThan(0);
      expect(settled).toBe(false);
      await remover.query("COMMIT");
      await expect(switching).rejects.toMatchObject({ code: "BM404" });
    } finally { remover.release(); }
    expect((await inspect.query("SELECT selected_tenant_id FROM bm_auth.sessions WHERE id=$1", [personSession])).rows[0]?.selected_tenant_id).toBe(a.tenantId);
    expect((await readBusinessDirectory(pool, personSession)).map((item) => item.tenant_id)).toEqual([a.tenantId]);
  });
});
