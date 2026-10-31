import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import * as db from "@bm/database";
import { withPolicyConnection } from "../../packages/database/src/pool";
import { outageDatabase } from "../support/outage-database.mjs";
import { createOwnedDatabasePool, endOwnedDatabasePool } from "../support/owned-database-pool";
import { createPosMigrationTenant } from "../support/pos-migration-fixture";

const isolated = outageDatabase(process.env, db.createDatabasePool);
let runtime: db.DatabasePool, inspect: db.DatabasePool;
beforeAll(async () => {
  await isolated.setup();
  runtime = createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_DATABASE_URL ?? "");
  inspect = createOwnedDatabasePool(isolated.environment.OUTAGE_TEST_MIGRATION_DATABASE_URL ?? "");
});
afterAll(async () => {
  await Promise.all([runtime, inspect].filter(Boolean).map(endOwnedDatabasePool));
  await isolated.close();
});

it("resolves current owner authority with one checkout and leaves no actor or tenant on the connection", async () => {
  const f = await createPosMigrationTenant(runtime, "Policy lease");
  let acquisitions = 0;
  const acquired = () => { acquisitions++; };
  runtime.on("acquire", acquired);
  let context: db.AuthenticatedPolicyContext;
  try {
    context = await db.resolvePolicyContext(runtime, f.owner.userId, { selectedTenantId: f.tenantId });
  } finally { runtime.off("acquire", acquired); }
  expect(acquisitions).toBe(1);
  expect(context.membership?.role).toBe("primary_owner");
  expect(context.tenantId).toBe(f.tenantId);
  expect(context.locations.map(l => l.locationId).sort()).toEqual([...f.locations].sort());
  expect(context.grants.some(g => g.feature === "operations")).toBe(true);
  await expect(db.resolvePolicyContext(runtime, f.owner.userId, { selectedTenantId: randomUUID() }))
    .rejects.toThrow("Selected tenant is not authorized");
  const row = (await runtime.query("SELECT current_user, nullif(current_setting('app.actor_id',true),'') actor, nullif(current_setting('app.tenant_id',true),'') tenant")).rows[0];
  expect(row.current_user).toBe("bm_test_runtime");
  expect(row.actor).toBeNull(); expect(row.tenant).toBeNull();
});

it("reuses the physical connection while retaining separate transactions and fresh committed permissions", async () => {
  const f = await createPosMigrationTenant(runtime, "Lease freshness");
  const subject = await db.provisionIdentity(runtime, { email: `${randomUUID()}@example.invalid`, name: "Synthetic partner", emailVerified: true });
  const member = await db.addTenantMembership(runtime, { tenantId: f.tenantId, actorUserId: f.owner.userId, subjectUserId: subject, role: "partner", idempotencyKey: randomUUID() });
  const grantId = await db.delegatePermission(runtime, { tenantId: f.tenantId, actorUserId: f.owner.userId, subjectMembershipId: member, grant: { locationId: f.locations[0], feature: "operations", actions: ["view"], fields: ["operations.*"], canDelegate: false }, idempotencyKey: randomUUID() });
  await withPolicyConnection(runtime, async connection => {
    const before = await connection.transaction({ actorId: subject, tenantId: f.tenantId }, async client => {
      const state = (await client.query("SELECT pg_backend_pid() pid,pg_current_xact_id()::text xid")).rows[0];
      expect((await db.loadEffectiveGrants(client, member)).some(g => g.feature === "operations")).toBe(true);
      return state;
    });
    const clean = (await connection.query("SELECT current_user,nullif(current_setting('app.actor_id',true),'') actor,nullif(current_setting('app.tenant_id',true),'') tenant")).rows[0];
    if (clean === undefined) throw new Error("Expected connection state.");
    expect(clean.current_user).toBe("bm_test_runtime"); expect(clean.actor).toBeNull(); expect(clean.tenant).toBeNull();
    await db.revokePermission(runtime, { tenantId: f.tenantId, actorUserId: f.owner.userId, grantId, expectedVersion: 1, idempotencyKey: randomUUID() });
    await connection.transaction({ actorId: subject, tenantId: f.tenantId }, async client => {
      const after = (await client.query("SELECT pg_backend_pid() pid,pg_current_xact_id()::text xid")).rows[0];
      expect(after.pid).toBe(before.pid); expect(after.xid).not.toBe(before.xid);
      expect((await db.loadEffectiveGrants(client, member)).some(g => g.feature === "operations")).toBe(false);
    });
  });
});

it("rolls back ordinary policy errors and destroys a server-cancelled lease", async () => {
  const actorId = randomUUID();
  await withPolicyConnection(runtime, async connection => {
    await expect(connection.transaction({ actorId }, c => c.query("SELECT 1/0"))).rejects.toMatchObject({ code: "22012" });
    expect((await connection.query("SELECT 1 n")).rows[0]?.n).toBe(1);
  });
  let pid = 0;
  await expect(withPolicyConnection(runtime, connection => connection.transaction({ actorId }, async c => {
    pid = Number((await c.query("SELECT pg_backend_pid() pid")).rows[0].pid);
    await c.query("SET LOCAL statement_timeout = '50ms'");
    await c.query("SELECT pg_sleep(1)");
  }))).rejects.toMatchObject({ code: "57014" });
  await expect.poll(async () => Number((await inspect.query("SELECT count(*) n FROM pg_stat_activity WHERE pid=$1", [pid])).rows[0].n)).toBe(0);
  expect(await db.databaseIsReady(runtime)).toBe(true);
});

it("preserves an explicit caller deadline on the identity reads", async () => {
  const bounded = db.deadlineAwareDatabasePool(runtime);
  await expect(db.withDatabaseDeadline({ absoluteMilliseconds: 0 }, () => db.resolvePolicyContext(bounded, randomUUID())))
    .rejects.toBeInstanceOf(db.DatabaseDeadlineExceededError);
  expect(await db.databaseIsReady(runtime)).toBe(true);
});
