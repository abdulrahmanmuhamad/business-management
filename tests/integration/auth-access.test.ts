import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  changeMembership,
  createDatabasePool,
  createTenantFoundation,
  delegatePermission,
  isSupportGrantActive,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  requirePermission,
  resolvePolicyContext,
  revokeSession,
  setIdentityStatus,
  withTenantTransaction
} from "@bm/database";
import { withPolicyTransaction } from "../../packages/database/src/pool.js";
import {
  approveSupportGrant,
  requestSupportGrant,
  revokeSupportGrant
} from "../legacy-support-fixture.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
const pool = createDatabasePool(databaseUrl);

interface TenantFixture {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly locationA: string;
  readonly locationB: string;
  readonly ownerUserId: string;
  readonly ownerMembershipId: string;
}

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.invalid`, name: `Synthetic ${label}`, emailVerified: true
  });
}

async function tenant(label: string): Promise<TenantFixture> {
  const tenantId = randomUUID(), legalEntityId = randomUUID(), locationA = randomUUID(), locationB = randomUUID();
  const ownerUserId = await identity(`${label}-owner`);
  await createTenantFoundation(pool, {
    tenantId, tenantName: `Synthetic ${label}`, legalEntityId, legalEntityName: `Synthetic ${label} entity`,
    locationId: locationA, locationName: `${label} Location A`, locationType: "gas_station",
    timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
    pncWindowCutoff: "05:00", businessDayCutoff: "04:00"
  });
  await withTenantTransaction(pool, tenantId, (client) => client.query(
    `INSERT INTO bm.locations
     (tenant_id, id, legal_entity_id, name, location_type, timezone, currency, currency_precision, pnc_window_cutoff, business_day_cutoff)
     VALUES ($1, $2, $3, $4, 'restaurant', 'America/New_York', 'USD', 2, '05:00', '04:00')`,
    [tenantId, locationB, legalEntityId, `${label} Location B`]
  ));
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
  return { tenantId, legalEntityId, locationA, locationB, ownerUserId, ownerMembershipId };
}

afterAll(async () => { await pool.end(); });

describe("BM-007 authenticated identity and tenant policy", () => {
  let first: TenantFixture;
  let second: TenantFixture;
  beforeAll(async () => { first = await tenant("Access A"); second = await tenant("Access B"); });

  it("returns only the pending state for an authenticated unassigned user", async () => {
    const userId = await identity("unassigned");
    const context = await resolvePolicyContext(pool, userId);
    expect(context).toMatchObject({ userId, pending: true, locations: [], grants: [] });
    expect(context.tenantId).toBeUndefined();
  });

  it("rejects client-supplied tenant tampering and keeps FORCE RLS effective", async () => {
    await expect(resolvePolicyContext(pool, first.ownerUserId, { selectedTenantId: second.tenantId }))
      .rejects.toThrow("not authorized");
    const rows = await withPolicyTransaction(pool, { actorId: first.ownerUserId, tenantId: first.tenantId }, (client) =>
      client.query("SELECT id FROM bm.locations WHERE tenant_id = $1", [second.tenantId])
    );
    expect(rows.rowCount).toBe(0);
  });

  it("denies employee elevation and hidden sensitive backend fields", async () => {
    const employeeUserId = await identity("employee");
    const employeeMembershipId = await addTenantMembership(pool, {
      tenantId: first.tenantId, actorUserId: first.ownerUserId, subjectUserId: employeeUserId, role: "employee",
      idempotencyKey: randomUUID()
    });
    await assignLocation(pool, {
      tenantId: first.tenantId, actorUserId: first.ownerUserId, membershipId: employeeMembershipId,
      locationId: first.locationA, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
    });
    const employee = await resolvePolicyContext(pool, employeeUserId, { selectedTenantId: first.tenantId });
    expect(() => requirePermission(employee, {
      locationId: first.locationA, feature: "payroll", action: "view", fields: ["employee_rate"]
    })).toThrow("denied_by_default");
    await expect(changeMembership(pool, {
      tenantId: first.tenantId, actorUserId: employeeUserId, membershipId: employeeMembershipId,
      role: "manager", status: "active", expectedVersion: 1, idempotencyKey: randomUUID()
    })).rejects.toThrow("denied_by_default");
  });

  it("keeps location roles and permissions independent for the same global identity", async () => {
    const userId = await identity("multi-location");
    const membershipId = await addTenantMembership(pool, {
      tenantId: first.tenantId, actorUserId: first.ownerUserId, subjectUserId: userId, role: "manager",
      idempotencyKey: randomUUID()
    });
    await assignLocation(pool, {
      tenantId: first.tenantId, actorUserId: first.ownerUserId, membershipId,
      locationId: first.locationA, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
    });
    await assignLocation(pool, {
      tenantId: first.tenantId, actorUserId: first.ownerUserId, membershipId,
      locationId: first.locationB, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
    });
    const context = await resolvePolicyContext(pool, userId, { selectedTenantId: first.tenantId });
    expect(context.locations.map((row) => [row.locationId, row.role])).toEqual([
      [first.locationA, "manager"], [first.locationB, "employee"]
    ]);
    expect(() => requirePermission(context, {
      locationId: first.locationA, feature: "location_assignments", action: "manage_assignments"
    })).not.toThrow();
    expect(() => requirePermission(context, {
      locationId: first.locationB, feature: "location_assignments", action: "manage_assignments"
    })).toThrow("denied_by_default");
  });

  it("constrains manager delegation, self-grants, and unrelated locations", async () => {
    const managerUserId = await identity("manager");
    const managerMembershipId = await addTenantMembership(pool, {
      tenantId: first.tenantId, actorUserId: first.ownerUserId, subjectUserId: managerUserId, role: "manager",
      idempotencyKey: randomUUID()
    });
    await assignLocation(pool, {
      tenantId: first.tenantId, actorUserId: first.ownerUserId, membershipId: managerMembershipId,
      locationId: first.locationA, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
    });
    const employeeMembershipId = await addTenantMembership(pool, {
      tenantId: first.tenantId, actorUserId: first.ownerUserId, subjectUserId: await identity("managed-employee"), role: "employee",
      idempotencyKey: randomUUID()
    });
    await expect(delegatePermission(pool, {
      tenantId: first.tenantId, actorUserId: managerUserId, subjectMembershipId: managerMembershipId,
      grant: { locationId: first.locationA, feature: "location_assignments", actions: ["view"], fields: ["*"], canDelegate: false },
      idempotencyKey: randomUUID()
    })).rejects.toThrow("exceeds");
    await expect(delegatePermission(pool, {
      tenantId: first.tenantId, actorUserId: managerUserId, subjectMembershipId: employeeMembershipId,
      grant: { locationId: first.locationB, feature: "location_assignments", actions: ["view"], fields: ["*"], canDelegate: false },
      idempotencyKey: randomUUID()
    })).rejects.toThrow("exceeds");
    await expect(delegatePermission(pool, {
      tenantId: first.tenantId, actorUserId: managerUserId, subjectMembershipId: employeeMembershipId,
      grant: { locationId: first.locationA, feature: "payroll", actions: ["view"], fields: ["*"], canDelegate: false },
      idempotencyKey: randomUUID()
    })).rejects.toThrow("exceeds");
  });

  it("technically prevents a partner from removing or demoting the protected owner", async () => {
    const partnerUserId = await identity("partner");
    await addTenantMembership(pool, {
      tenantId: first.tenantId, actorUserId: first.ownerUserId, subjectUserId: partnerUserId, role: "partner",
      idempotencyKey: randomUUID()
    });
    await expect(changeMembership(pool, {
      tenantId: first.tenantId, actorUserId: partnerUserId, membershipId: first.ownerMembershipId,
      role: "employee", status: "revoked", expectedVersion: 1, idempotencyKey: randomUUID()
    })).rejects.toThrow("protected primary owner");
    await expect(withPolicyTransaction(pool, { actorId: partnerUserId, tenantId: first.tenantId }, (client) =>
      client.query("DELETE FROM bm.tenant_memberships WHERE id = $1", [first.ownerMembershipId])
    )).rejects.toThrow("protected primary owner");
  });

  it("clears policy settings at transaction boundaries so pooled contexts cannot leak", async () => {
    await withPolicyTransaction(pool, { actorId: first.ownerUserId, tenantId: first.tenantId }, async (client) => {
      expect((await client.query("SELECT bm.current_actor_id() AS actor, bm.current_tenant_id() AS tenant")).rows[0])
        .toEqual({ actor: first.ownerUserId, tenant: first.tenantId });
    });
    const client = await pool.connect();
    try {
      expect((await client.query("SELECT current_setting('app.actor_id', true) AS actor, current_setting('app.tenant_id', true) AS tenant")).rows[0])
        .toEqual({ actor: "", tenant: "" });
    } finally { client.release(); }
  });
});

describe("BM-007 support grants and account invalidation", () => {
  let fixture: TenantFixture;
  let adminUserId: string;
  beforeAll(async () => {
    fixture = await tenant("Support");
    adminUserId = await identity("platform-admin");
    await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [adminUserId]);
  });

  async function grant(mode: "READ_ONLY" | "FULL", start: Date, end: Date) {
    const grantId = await requestSupportGrant(pool, {
      tenantId: fixture.tenantId, administratorUserId: adminUserId, mode,
      locations: [fixture.locationA], features: ["about"],
      actions: mode === "READ_ONLY" ? ["view"] : ["view", "edit"], fields: ["name"],
      startsAt: start, endsAt: end, idempotencyKey: randomUUID()
    });
    await approveSupportGrant(pool, {
      tenantId: fixture.tenantId, grantId, ownerUserId: fixture.ownerUserId, authMethod: "passkey",
      expectedVersion: 1, idempotencyKey: randomUUID()
    });
    return grantId;
  }

  it("enforces exact [start,end) server-time boundaries", () => {
    const start = new Date("2026-01-01T00:00:00.000Z"), end = new Date("2026-01-02T00:00:00.000Z");
    const candidate = { status: "approved" as const, startsAt: start, endsAt: end };
    expect(isSupportGrantActive(candidate, new Date(start.getTime() - 1))).toBe(false);
    expect(isSupportGrantActive(candidate, start)).toBe(true);
    expect(isSupportGrantActive(candidate, new Date(end.getTime() - 1))).toBe(true);
    expect(isSupportGrantActive(candidate, end)).toBe(false);
  });

  it("keeps READ_ONLY non-mutating and FULL within approved tenant/location/feature/field scope", async () => {
    const start = new Date(Date.now() - 60_000), end = new Date(Date.now() + 600_000);
    const readOnlyId = await grant("READ_ONLY", start, end);
    const readOnly = await resolvePolicyContext(pool, adminUserId, { selectedTenantId: fixture.tenantId, supportGrantId: readOnlyId });
    expect(() => requirePermission(readOnly, { locationId: fixture.locationA, feature: "about", action: "edit", mutation: true })).toThrow("read_only");
    await expect(withPolicyTransaction(pool, {
      actorId: adminUserId, tenantId: fixture.tenantId, supportGrantId: readOnlyId
    }, (client) => client.query(
      "INSERT INTO bm.tenant_settings (tenant_id, key, value) VALUES ($1, 'support-write-probe', '{}')",
      [fixture.tenantId]
    ))).rejects.toThrow(/read-only/u);
    const fullId = await grant("FULL", start, end);
    const full = await resolvePolicyContext(pool, adminUserId, { selectedTenantId: fixture.tenantId, supportGrantId: fullId });
    expect(() => requirePermission(full, { locationId: fixture.locationA, feature: "about", action: "edit", fields: ["name"], mutation: true })).not.toThrow();
    expect(() => requirePermission(full, { locationId: fixture.locationB, feature: "about", action: "view" })).toThrow("denied_by_default");
    expect(() => requirePermission(full, { locationId: fixture.locationA, feature: "payroll", action: "view" })).toThrow("denied_by_default");
    expect(() => requirePermission(full, { locationId: fixture.locationA, feature: "about", action: "view", fields: ["bank_account"] })).toThrow("denied_by_default");
    expect(() => requirePermission(full, { locationId: fixture.locationA, feature: "memberships", action: "edit", mutation: true, protectedOwnerMutation: true })).toThrow("protected_owner");
  });

  it("denies expired and revoked grants, and permits the owner to revoke early", async () => {
    const expiredId = await grant("READ_ONLY", new Date(Date.now() - 120_000), new Date(Date.now() - 60_000));
    await expect(resolvePolicyContext(pool, adminUserId, { selectedTenantId: fixture.tenantId, supportGrantId: expiredId }))
      .rejects.toThrow("not active");
    const activeId = await grant("READ_ONLY", new Date(Date.now() - 60_000), new Date(Date.now() + 600_000));
    await revokeSupportGrant(pool, {
      tenantId: fixture.tenantId, grantId: activeId, ownerUserId: fixture.ownerUserId,
      expectedVersion: 2, idempotencyKey: randomUUID()
    });
    await expect(resolvePolicyContext(pool, adminUserId, { selectedTenantId: fixture.tenantId, supportGrantId: activeId }))
      .rejects.toThrow("not active");
  });

  it("prevents an administrator who is also an owner from approving their own grant", async () => {
    const selfTenant = await tenant("Self approval");
    await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [selfTenant.ownerUserId]);
    const grantId = await requestSupportGrant(pool, {
      tenantId: selfTenant.tenantId, administratorUserId: selfTenant.ownerUserId, mode: "READ_ONLY",
      locations: [selfTenant.locationA], features: ["about"], actions: ["view"], fields: ["name"],
      startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 60_000),
      idempotencyKey: randomUUID()
    });
    await expect(approveSupportGrant(pool, {
      tenantId: selfTenant.tenantId, grantId, ownerUserId: selfTenant.ownerUserId, authMethod: "passkey",
      expectedVersion: 1, idempotencyKey: randomUUID()
    })).rejects.toThrow("own grant");
  });

  it("revokes sessions and invalidates every session when an account is disabled", async () => {
    const userId = await identity("session-user");
    const first = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
    const second = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
    await pool.query(
      `INSERT INTO bm_auth.sessions (id, user_id, token, expires_at) VALUES
       ($1, $2, $3, transaction_timestamp() + interval '1 hour'),
       ($4, $2, $5, transaction_timestamp() + interval '1 hour')`,
      [randomUUID(), userId, first, randomUUID(), second]
    );
    expect(await revokeSession(pool, userId, first)).toBe(true);
    expect((await pool.query("SELECT count(*)::int AS count FROM bm_auth.sessions WHERE user_id = $1", [userId])).rows[0]?.count).toBe(1);
    await setIdentityStatus(pool, userId, userId, "disabled");
    expect((await pool.query("SELECT count(*)::int AS count FROM bm_auth.sessions WHERE user_id = $1", [userId])).rows[0]?.count).toBe(0);
    await expect(resolvePolicyContext(pool, userId)).rejects.toThrow("not active");
  });
});
