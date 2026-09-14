import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  approveSupportGrant,
  assignLocation,
  changeLocationAssignment,
  changeMembership,
  createDatabasePool,
  createTenantFoundation,
  delegatePermission,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  readAuthorizedLocationAbout,
  requestSupportGrant,
  requirePermission,
  resolvePolicyContext,
  revokePermission,
  revokeSupportGrant,
  withTenantTransaction
} from "@bm/database";
import { withPolicyTransaction } from "../../packages/database/src/pool.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
if (!process.env.TEST_DATABASE_URL || !process.env.TEST_MIGRATION_DATABASE_URL) {
  throw new Error("Test database URLs are required.");
}
const pool = createDatabasePool(process.env.TEST_DATABASE_URL);
const migrator = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL);

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.invalid`, name: `Synthetic ${label}`, emailVerified: true
  });
}

async function tenant(label: string) {
  const tenantId = randomUUID(), legalEntityId = randomUUID(), locationA = randomUUID(), locationB = randomUUID();
  const ownerUserId = await identity(`${label}-owner`);
  await createTenantFoundation(pool, {
    tenantId, tenantName: `Synthetic ${label}`, legalEntityId, legalEntityName: `Synthetic ${label} entity`,
    locationId: locationA, locationName: `${label} A`, locationType: "gas_station",
    timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
    pncWindowCutoff: "05:00", businessDayCutoff: "04:00"
  });
  await withTenantTransaction(pool, tenantId, (client) => client.query(
    `INSERT INTO bm.locations
     (tenant_id, id, legal_entity_id, name, location_type, timezone, currency,
      currency_precision, pnc_window_cutoff, business_day_cutoff)
     VALUES ($1, $2, $3, $4, 'restaurant', 'America/New_York', 'USD', 2, '05:00', '04:00')`,
    [tenantId, locationB, legalEntityId, `${label} B`]
  ));
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
  return { tenantId, locationA, locationB, ownerUserId, ownerMembershipId };
}

afterAll(async () => { await pool.end(); await migrator.end(); });

describe("BM-007 current authority and command remediation", () => {
  it("removes stale role and assignment authority without resurrection", async () => {
    const fixture = await tenant("stale-authority");
    const managerUserId = await identity("stale-manager");
    const membershipId = await addTenantMembership(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, subjectUserId: managerUserId,
      role: "manager", idempotencyKey: randomUUID()
    });
    const assignmentId = await assignLocation(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, membershipId,
      locationId: fixture.locationA, role: "manager", activeFrom: "2020-01-01",
      idempotencyKey: randomUUID()
    });
    const before = await resolvePolicyContext(pool, managerUserId, { selectedTenantId: fixture.tenantId });
    expect(() => requirePermission(before, {
      locationId: fixture.locationA, feature: "location_assignments", action: "manage_assignments"
    })).not.toThrow();

    await changeLocationAssignment(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, assignmentId,
      role: "manager", status: "inactive", activeFrom: "2020-01-01", expectedVersion: 1,
      idempotencyKey: randomUUID()
    });
    const assignmentRevoked = await resolvePolicyContext(pool, managerUserId, { selectedTenantId: fixture.tenantId });
    expect(assignmentRevoked.grants).toEqual([]);

    await changeMembership(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, membershipId,
      role: "employee", status: "active", expectedVersion: 1, idempotencyKey: randomUUID()
    });
    const afterDemotion = await resolvePolicyContext(pool, managerUserId, { selectedTenantId: fixture.tenantId });
    expect(afterDemotion.grants).toEqual([]);
    await expect(changeMembership(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, membershipId,
      role: "employee", status: "active", expectedVersion: 1, idempotencyKey: randomUUID()
    })).rejects.toThrow("Expected version 1");
    expect((await withPolicyTransaction(pool, {
      actorId: fixture.ownerUserId, tenantId: fixture.tenantId
    }, (client) => client.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM bm.permission_grants WHERE membership_id = $1 AND revoked_at IS NULL",
      [membershipId]
    ))).rows[0]?.count).toBe(0);
  });

  it("excludes future and expired assignment windows from effective authority", async () => {
    const fixture = await tenant("assignment-windows");
    const userId = await identity("window-manager");
    const membershipId = await addTenantMembership(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, subjectUserId: userId,
      role: "manager", idempotencyKey: randomUUID()
    });
    await assignLocation(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, membershipId,
      locationId: fixture.locationA, role: "manager", activeFrom: "2099-01-01",
      idempotencyKey: randomUUID()
    });
    await assignLocation(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, membershipId,
      locationId: fixture.locationB, role: "manager", activeFrom: "2020-01-01", activeUntil: "2020-01-02",
      idempotencyKey: randomUUID()
    });
    const context = await resolvePolicyContext(pool, userId, { selectedTenantId: fixture.tenantId });
    expect(context.locations).toEqual([]);
    expect(context.grants).toEqual([]);
  });

  it("prevents direct-SQL suspension/reactivation from resurrecting grants", async () => {
    const fixture = await tenant("direct-reactivation");
    const partnerUserId = await identity("direct-partner");
    const membershipId = await addTenantMembership(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, subjectUserId: partnerUserId,
      role: "partner", idempotencyKey: randomUUID()
    });
    await withPolicyTransaction(pool, { actorId: fixture.ownerUserId, tenantId: fixture.tenantId }, async (client) => {
      await client.query("UPDATE bm.tenant_memberships SET status = 'suspended' WHERE id = $1", [membershipId]);
      await client.query("UPDATE bm.tenant_memberships SET status = 'active' WHERE id = $1", [membershipId]);
    });
    const context = await resolvePolicyContext(pool, partnerUserId, { selectedTenantId: fixture.tenantId });
    expect(context.grants).toEqual([]);
    const remaining = await withPolicyTransaction(pool, {
      actorId: fixture.ownerUserId, tenantId: fixture.tenantId
    }, (client) => client.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM bm.permission_grants WHERE membership_id = $1 AND revoked_at IS NULL",
      [membershipId]
    ));
    expect(remaining.rows[0]?.count).toBe(0);
  });

  it("protects primary-owner grants from update and delete through direct SQL", async () => {
    const fixture = await tenant("owner-grant-protection");
    const lookup = await migrator.connect();
    await lookup.query("BEGIN");
    await lookup.query("SELECT set_config('app.tenant_id', $1, true)", [fixture.tenantId]);
    const grant = await lookup.query<{ id: string }>(
      "SELECT id FROM bm.permission_grants WHERE membership_id = $1 LIMIT 1", [fixture.ownerMembershipId]
    );
    await lookup.query("ROLLBACK");
    lookup.release();
    const grantId = grant.rows[0]?.id;
    expect(grantId).toBeDefined();
    const attack = async (sql: string) => {
      const client = await migrator.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [fixture.tenantId]);
        await client.query(sql, [grantId]);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    };
    await expect(attack(
      "UPDATE bm.permission_grants SET revoked_at = transaction_timestamp() WHERE id = $1"
    )).rejects.toThrow("protected primary owner");
    await expect(attack("DELETE FROM bm.permission_grants WHERE id = $1"))
      .rejects.toThrow("protected primary owner");
  });

  it("deduplicates concurrent commands, rejects key reuse, and reauthorizes replay", async () => {
    const fixture = await tenant("idempotency");
    const subjectUserId = await identity("idempotent-subject");
    const key = `member-${randomUUID()}`;
    const command = {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, subjectUserId,
      role: "employee" as const, idempotencyKey: key
    };
    const [first, second] = await Promise.all([
      addTenantMembership(pool, command), addTenantMembership(pool, command)
    ]);
    expect(second).toBe(first);
    const evidence = await withPolicyTransaction(pool, {
      actorId: fixture.ownerUserId, tenantId: fixture.tenantId
    }, async (client) => ({
      audit: (await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM bm.audit_events WHERE record_id = $1 AND action = 'membership.created'", [first]
      )).rows[0]?.count,
      outbox: (await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM bm.outbox_events WHERE aggregate_id = $1", [first]
      )).rows[0]?.count
    }));
    expect(evidence).toEqual({ audit: 1, outbox: 1 });
    await expect(addTenantMembership(pool, {
      ...command, subjectUserId: await identity("idempotency-conflict")
    })).rejects.toThrow("different request");

    const partnerUserId = await identity("replay-partner");
    const partnerMembershipId = await addTenantMembership(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, subjectUserId: partnerUserId,
      role: "partner", idempotencyKey: randomUUID()
    });
    const delegatedKey = `partner-member-${randomUUID()}`;
    const delegated = {
      tenantId: fixture.tenantId, actorUserId: partnerUserId, subjectUserId: await identity("partner-subject"),
      role: "employee" as const, idempotencyKey: delegatedKey
    };
    await addTenantMembership(pool, delegated);
    await changeMembership(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, membershipId: partnerMembershipId,
      role: "partner", status: "suspended", expectedVersion: 1, idempotencyKey: randomUUID()
    });
    await expect(addTenantMembership(pool, delegated)).rejects.toThrow("Active tenant membership");
  });

  it("replays permission revocation only after current reauthorization", async () => {
    const fixture = await tenant("permission-revoke-replay");
    const secondTenant = await tenant("permission-revoke-replay-second");
    const actorUserId = await identity("permission-revoke-actor");
    const subjectUserId = await identity("permission-revoke-subject");
    const actorMembershipId = await addTenantMembership(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, subjectUserId: actorUserId,
      role: "partner", idempotencyKey: randomUUID()
    });
    const subjectMembershipId = await addTenantMembership(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, subjectUserId,
      role: "partner", idempotencyKey: randomUUID()
    });
    const grantInput = {
      locationId: null, feature: "about" as const, actions: ["view" as const],
      fields: ["name"], canDelegate: false
    };
    const grantId = await delegatePermission(pool, {
      tenantId: fixture.tenantId, actorUserId, subjectMembershipId, grant: grantInput,
      idempotencyKey: randomUUID()
    });
    const key = `permission-revoke-${randomUUID()}`;
    const command = {
      tenantId: fixture.tenantId, actorUserId, grantId, expectedVersion: 1, idempotencyKey: key
    };
    expect(await revokePermission(pool, command)).toEqual({ id: grantId, version: 2 });
    expect(await revokePermission(pool, command)).toEqual({ id: grantId, version: 2 });
    const evidence = await withPolicyTransaction(pool, {
      actorId: fixture.ownerUserId, tenantId: fixture.tenantId
    }, async (client) => ({
      grant: (await client.query<{ version: number; revoked: boolean }>(
        "SELECT version, revoked_at IS NOT NULL AS revoked FROM bm.permission_grants WHERE id = $1", [grantId]
      )).rows[0],
      audit: (await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM bm.audit_events WHERE record_id = $1 AND action = 'permission.revoked'",
        [grantId]
      )).rows[0]?.count,
      outbox: (await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM bm.outbox_events WHERE aggregate_id = $1 AND aggregate_version = 2",
        [grantId]
      )).rows[0]?.count
    }));
    expect(evidence).toEqual({ grant: { version: 2, revoked: true }, audit: 1, outbox: 1 });
    await expect(revokePermission(pool, { ...command, expectedVersion: 2 }))
      .rejects.toThrow("different request");

    const staleGrantId = await delegatePermission(pool, {
      tenantId: fixture.tenantId, actorUserId, subjectMembershipId, grant: grantInput,
      idempotencyKey: randomUUID()
    });
    await expect(revokePermission(pool, {
      tenantId: fixture.tenantId, actorUserId, grantId: staleGrantId,
      expectedVersion: 9, idempotencyKey: randomUUID()
    })).rejects.toThrow("Expected version 9");

    const secondActorMembershipId = await addTenantMembership(pool, {
      tenantId: secondTenant.tenantId, actorUserId: secondTenant.ownerUserId,
      subjectUserId: actorUserId, role: "partner", idempotencyKey: randomUUID()
    });
    expect(secondActorMembershipId).toBeDefined();
    const secondSubjectMembershipId = await addTenantMembership(pool, {
      tenantId: secondTenant.tenantId, actorUserId: secondTenant.ownerUserId,
      subjectUserId, role: "partner", idempotencyKey: randomUUID()
    });
    const secondGrantId = await delegatePermission(pool, {
      tenantId: secondTenant.tenantId, actorUserId, subjectMembershipId: secondSubjectMembershipId,
      grant: grantInput, idempotencyKey: randomUUID()
    });
    expect(await revokePermission(pool, {
      tenantId: secondTenant.tenantId, actorUserId, grantId: secondGrantId,
      expectedVersion: 1, idempotencyKey: key
    })).toEqual({ id: secondGrantId, version: 2 });

    await changeMembership(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, membershipId: actorMembershipId,
      role: "partner", status: "suspended", expectedVersion: 1, idempotencyKey: randomUUID()
    });
    await expect(revokePermission(pool, command)).rejects.toThrow("Active tenant membership");
  });

  it("serializes source revocation against delegation and denies the stale mutation", async () => {
    const fixture = await tenant("delegation-race");
    const managerUserId = await identity("race-manager");
    const managerMembershipId = await addTenantMembership(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, subjectUserId: managerUserId,
      role: "manager", idempotencyKey: randomUUID()
    });
    await assignLocation(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, membershipId: managerMembershipId,
      locationId: fixture.locationA, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
    });
    const employeeMembershipId = await addTenantMembership(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId,
      subjectUserId: await identity("race-employee"), role: "employee", idempotencyKey: randomUUID()
    });
    await assignLocation(pool, {
      tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId, membershipId: employeeMembershipId,
      locationId: fixture.locationA, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
    });
    const authorizedGrantId = await delegatePermission(pool, {
      tenantId: fixture.tenantId, actorUserId: managerUserId, subjectMembershipId: employeeMembershipId,
      grant: {
        locationId: fixture.locationA, feature: "location_assignments", actions: ["view"],
        fields: ["*"], canDelegate: false
      },
      idempotencyKey: randomUUID()
    });
    expect(authorizedGrantId).toMatch(/^[0-9a-f-]{36}$/u);
    const source = await withPolicyTransaction(pool, {
      actorId: fixture.ownerUserId, tenantId: fixture.tenantId
    }, (client) => client.query<{ id: string }>(
      `SELECT id FROM bm.permission_grants WHERE membership_id = $1
       AND feature = 'location_assignments' AND revoked_at IS NULL`, [managerMembershipId]
    ));
    const sourceId = source.rows[0]?.id;
    expect(sourceId).toBeDefined();

    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SET LOCAL ROLE bm_app");
      await locker.query("SELECT set_config('app.tenant_id', $1, true)", [fixture.tenantId]);
      await locker.query("UPDATE bm.permission_grants SET revoked_at = transaction_timestamp() WHERE id = $1", [sourceId]);
      let settled = false;
      const attemptKey = `race-${randomUUID()}`;
      const evidence = () => withPolicyTransaction(pool, {
        actorId: fixture.ownerUserId, tenantId: fixture.tenantId
      }, async (client) => (await client.query<{ grants: number; audits: number; outbox: number; idempotency: number }>(
        `SELECT
          (SELECT count(*)::int FROM bm.permission_grants) AS grants,
          (SELECT count(*)::int FROM bm.audit_events) AS audits,
          (SELECT count(*)::int FROM bm.outbox_events) AS outbox,
          (SELECT count(*)::int FROM bm.idempotency_records WHERE idempotency_key = $1) AS idempotency`,
        [attemptKey]
      )).rows[0]);
      const beforeRejected = await evidence();
      const attempt = delegatePermission(pool, {
        tenantId: fixture.tenantId, actorUserId: managerUserId, subjectMembershipId: employeeMembershipId,
        grant: {
          locationId: fixture.locationA, feature: "location_assignments", actions: ["view"],
          fields: ["*"], canDelegate: false
        },
        idempotencyKey: attemptKey
      }).finally(() => { settled = true; });
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      expect(settled).toBe(false);
      await locker.query("COMMIT");
      await expect(attempt).rejects.toThrow("current authority");
      expect(await evidence()).toEqual(beforeRejected);
    } finally {
      await locker.query("ROLLBACK").catch(() => undefined);
      locker.release();
    }
  });
});

describe("BM-007 support RLS and fresh service authorization", () => {
  it.each(["READ_ONLY", "FULL"] as const)(
    "keeps %s support service and RLS location scopes identical",
    async (mode) => {
      const fixture = await tenant(`support-location-scope-${mode}`);
      const adminUserId = await identity(`support-location-scope-admin-${mode}`);
      await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [adminUserId]);
      await expect(requestSupportGrant(pool, {
        tenantId: fixture.tenantId, administratorUserId: adminUserId, mode,
        locations: [], features: ["about"], actions: ["view"],
        fields: ["name", "location_type", "timezone", "currency"],
        startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 600_000),
        idempotencyKey: randomUUID()
      })).rejects.toThrow("enumerate at least one location");
      const emptyRequestedId = randomUUID();
      await withPolicyTransaction(pool, {
        actorId: adminUserId, tenantId: fixture.tenantId
      }, (client) => client.query(
        `INSERT INTO bm.support_grants
         (tenant_id, id, administrator_user_id, mode, locations, features, actions, fields,
          starts_at, ends_at, requested_by_user_id)
         VALUES ($1, $2, $3, $4, ARRAY[]::uuid[], ARRAY['about']::text[], ARRAY['view']::text[],
          ARRAY['name']::text[], transaction_timestamp() - interval '1 minute',
          transaction_timestamp() + interval '10 minutes', $3)`,
        [fixture.tenantId, emptyRequestedId, adminUserId, mode]
      ));
      await expect(approveSupportGrant(pool, {
        tenantId: fixture.tenantId, grantId: emptyRequestedId, ownerUserId: fixture.ownerUserId,
        authMethod: "passkey", expectedVersion: 1, idempotencyKey: randomUUID()
      })).rejects.toThrow("enumerate at least one location");

      const create = async (locations: string[]) => {
        const id = await requestSupportGrant(pool, {
          tenantId: fixture.tenantId, administratorUserId: adminUserId, mode,
          locations, features: ["about"], actions: ["view"],
          fields: ["name", "location_type", "timezone", "currency"],
          startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 600_000),
          idempotencyKey: randomUUID()
        });
        await approveSupportGrant(pool, {
          tenantId: fixture.tenantId, grantId: id, ownerUserId: fixture.ownerUserId,
          authMethod: "passkey", expectedVersion: 1, idempotencyKey: randomUUID()
        });
        return id;
      };

      const onlyA = await create([fixture.locationA]);
      const rlsA = await withPolicyTransaction(pool, {
        actorId: adminUserId, tenantId: fixture.tenantId, supportGrantId: onlyA
      }, (client) => client.query<{ id: string }>("SELECT id FROM bm.locations ORDER BY id"));
      expect(rlsA.rows.map((row) => row.id)).toEqual([fixture.locationA]);
      expect(await readAuthorizedLocationAbout(pool, {
        tenantId: fixture.tenantId, actorUserId: adminUserId,
        locationId: fixture.locationA, supportGrantId: onlyA
      })).toMatchObject({ id: fixture.locationA });
      await expect(readAuthorizedLocationAbout(pool, {
        tenantId: fixture.tenantId, actorUserId: adminUserId,
        locationId: fixture.locationB, supportGrantId: onlyA
      })).rejects.toThrow();

      const allCurrent = await create([fixture.locationA, fixture.locationB]);
      const rlsAll = await withPolicyTransaction(pool, {
        actorId: adminUserId, tenantId: fixture.tenantId, supportGrantId: allCurrent
      }, (client) => client.query<{ id: string }>("SELECT id FROM bm.locations ORDER BY id"));
      expect(new Set(rlsAll.rows.map((row) => row.id))).toEqual(new Set([fixture.locationA, fixture.locationB]));
      expect(await readAuthorizedLocationAbout(pool, {
        tenantId: fixture.tenantId, actorUserId: adminUserId,
        locationId: fixture.locationB, supportGrantId: allCurrent
      })).toMatchObject({ id: fixture.locationB });
    }
  );

  it("blocks direct cross-location reads and stale narrowed, expired, revoked, or field-limited contexts", async () => {
    const fixture = await tenant("support-boundary");
    const otherTenant = await tenant("support-boundary-other");
    const adminUserId = await identity("support-boundary-admin");
    await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [adminUserId]);
    await expect(resolvePolicyContext(pool, adminUserId, { selectedTenantId: fixture.tenantId }))
      .rejects.toThrow("not authorized");
    const createGrant = async (locations: string[], fields: string[]) => {
      const grantId = await requestSupportGrant(pool, {
        tenantId: fixture.tenantId, administratorUserId: adminUserId, mode: "READ_ONLY",
        locations, features: ["about"], actions: ["view"], fields,
        startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 600_000),
        idempotencyKey: randomUUID()
      });
      await approveSupportGrant(pool, {
        tenantId: fixture.tenantId, grantId, ownerUserId: fixture.ownerUserId, authMethod: "passkey",
        expectedVersion: 1, idempotencyKey: randomUUID()
      });
      return grantId;
    };
    const allFields = ["name", "location_type", "timezone", "currency"];
    const grantId = await createGrant([fixture.locationA], allFields);
    const direct = await withPolicyTransaction(pool, {
      actorId: adminUserId, tenantId: fixture.tenantId, supportGrantId: grantId
    }, (client) => client.query<{ id: string }>("SELECT id FROM bm.locations ORDER BY id"));
    expect(direct.rows.map((row) => row.id)).toEqual([fixture.locationA]);
    const tenantEscape = await withPolicyTransaction(pool, {
      actorId: adminUserId, tenantId: fixture.tenantId, supportGrantId: grantId
    }, (client) => client.query("SELECT id FROM bm.locations WHERE tenant_id = $1", [otherTenant.tenantId]));
    expect(tenantEscape.rowCount).toBe(0);
    await expect(readAuthorizedLocationAbout(pool, {
      tenantId: fixture.tenantId, actorUserId: adminUserId,
      locationId: fixture.locationB, supportGrantId: grantId
    })).rejects.toThrow();

    const narrowedId = await createGrant([fixture.locationA, fixture.locationB], allFields);
    await withPolicyTransaction(pool, { actorId: fixture.ownerUserId, tenantId: fixture.tenantId },
      (client) => client.query("UPDATE bm.support_grants SET locations = ARRAY[$2]::uuid[] WHERE id = $1", [narrowedId, fixture.locationA]));
    await expect(readAuthorizedLocationAbout(pool, {
      tenantId: fixture.tenantId, actorUserId: adminUserId,
      locationId: fixture.locationB, supportGrantId: narrowedId
    })).rejects.toThrow();

    const fieldLimitedId = await createGrant([fixture.locationA], ["name"]);
    await expect(readAuthorizedLocationAbout(pool, {
      tenantId: fixture.tenantId, actorUserId: adminUserId,
      locationId: fixture.locationA, supportGrantId: fieldLimitedId
    })).rejects.toThrow("denied_by_default");

    const revokedId = await createGrant([fixture.locationA], allFields);
    await revokeSupportGrant(pool, {
      tenantId: fixture.tenantId, grantId: revokedId, ownerUserId: fixture.ownerUserId,
      expectedVersion: 2, idempotencyKey: randomUUID()
    });
    await expect(readAuthorizedLocationAbout(pool, {
      tenantId: fixture.tenantId, actorUserId: adminUserId,
      locationId: fixture.locationA, supportGrantId: revokedId
    })).rejects.toThrow("not active");

    const expiredId = await createGrant([fixture.locationA], allFields);
    await withPolicyTransaction(pool, { actorId: fixture.ownerUserId, tenantId: fixture.tenantId },
      (client) => client.query(
        `UPDATE bm.support_grants SET starts_at = transaction_timestamp() - interval '2 minutes',
         ends_at = transaction_timestamp() - interval '1 minute' WHERE id = $1`, [expiredId]
      ));
    await expect(readAuthorizedLocationAbout(pool, {
      tenantId: fixture.tenantId, actorUserId: adminUserId,
      locationId: fixture.locationA, supportGrantId: expiredId
    })).rejects.toThrow("not active");
  });

  it("requires a current version for support extensions and deduplicates their effects", async () => {
    const fixture = await tenant("support-extension");
    const adminUserId = await identity("support-extension-admin");
    await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [adminUserId]);
    const baseId = await requestSupportGrant(pool, {
      tenantId: fixture.tenantId, administratorUserId: adminUserId, mode: "READ_ONLY",
      locations: [fixture.locationA], features: ["about"], actions: ["view"], fields: ["name"],
      startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 600_000),
      idempotencyKey: randomUUID()
    });
    await approveSupportGrant(pool, {
      tenantId: fixture.tenantId, grantId: baseId, ownerUserId: fixture.ownerUserId,
      authMethod: "passkey", expectedVersion: 1, idempotencyKey: randomUUID()
    });
    const window = { startsAt: new Date(Date.now() + 600_000), endsAt: new Date(Date.now() + 1_200_000) };
    await expect(requestSupportGrant(pool, {
      tenantId: fixture.tenantId, administratorUserId: adminUserId, mode: "READ_ONLY",
      locations: [fixture.locationA], features: ["about"], actions: ["view"], fields: ["name"],
      ...window, supersedesGrantId: baseId, supersedesExpectedVersion: 1,
      idempotencyKey: randomUUID()
    })).rejects.toThrow("Expected version 1");
    const key = `support-extension-${randomUUID()}`;
    const command = {
      tenantId: fixture.tenantId, administratorUserId: adminUserId, mode: "READ_ONLY" as const,
      locations: [fixture.locationA], features: ["about"], actions: ["view"] as const, fields: ["name"],
      ...window, supersedesGrantId: baseId, supersedesExpectedVersion: 2, idempotencyKey: key
    };
    const extensionId = await requestSupportGrant(pool, command);
    expect(await requestSupportGrant(pool, command)).toBe(extensionId);
    const evidence = await withPolicyTransaction(pool, {
      actorId: fixture.ownerUserId, tenantId: fixture.tenantId
    }, async (client) => ({
      grant: (await client.query<{ supersedes_grant_id: string }>(
        "SELECT supersedes_grant_id FROM bm.support_grants WHERE id = $1", [extensionId]
      )).rows[0],
      audit: (await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM bm.audit_events WHERE record_id = $1", [extensionId]
      )).rows[0]?.count,
      outbox: (await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM bm.outbox_events WHERE aggregate_id = $1", [extensionId]
      )).rows[0]?.count
    }));
    expect(evidence).toEqual({ grant: { supersedes_grant_id: baseId }, audit: 1, outbox: 1 });
  });
});
