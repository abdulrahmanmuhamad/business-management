import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  approveOrExtendSupportGrant,
  createDatabasePool,
  createTenantFoundation,
  delegatePermission,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  requestSupportGrant,
  resolvePolicyContext,
  revokePermission,
  revokeSupportGrant
} from "@bm/database";
import { restrictPartner } from "../support/restricted-partner.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const testMigrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (testDatabaseUrl === undefined || testMigrationDatabaseUrl === undefined) {
  throw new Error("BM-011 integration tests require isolated test database URLs.");
}
const pool = createDatabasePool(testDatabaseUrl);
const inspector = createDatabasePool(testMigrationDatabaseUrl);

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`,
    name: `Synthetic ${label}`,
    emailVerified: true
  });
}

async function session(
  userId: string,
  tenantId: string | null,
  supportGrantId: string | null = null,
  authMethod: "email_otp" | "passkey" = "passkey"
): Promise<string> {
  const sessionId = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,
        selected_tenant_id,selected_support_grant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '2 hours',$4,
             statement_timestamp(),$5,$6)`,
    [sessionId, userId, randomUUID().replaceAll("-", ""), authMethod, tenantId, supportGrantId]
  );
  return sessionId;
}

async function fixture(label: string) {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  await createTenantFoundation(pool, {
    tenantId,
    tenantName: `Synthetic ${label}`,
    legalEntityId,
    legalEntityName: `Synthetic ${label} entity`,
    locationId,
    locationName: `Synthetic ${label} location`,
    locationType: "gas_station",
    timezone: "America/New_York",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00",
    businessDayCutoff: "04:00"
  });
  const ownerUserId = await identity(`${label}-owner`);
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
  const administratorUserId = await identity(`${label}-administrator`);
  await pool.query(
    "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)",
    [administratorUserId]
  );
  return {
    tenantId,
    locationId,
    ownerUserId,
    ownerMembershipId,
    administratorUserId,
    ownerSessionId: await session(ownerUserId, tenantId),
    administratorSessionId: await session(administratorUserId, null, null, "email_otp")
  };
}

afterAll(async () => {
  await Promise.all([pool.end(), inspector.end()]);
});

describe("BM-011 Support Grant Management", () => {
  it("requests, narrows, approves, extends, expires dynamically, and preserves lineage", async () => {
    const target = await fixture("support-lifecycle");
    const startsAt = new Date(Date.now() - 60_000).toISOString();
    const endsAt = new Date(Date.now() + 600_000).toISOString();
    const requestKey = randomUUID();
    const requestInput = {
      sessionId: target.administratorSessionId,
      administratorId: target.administratorUserId,
      locationIds: [target.locationId],
      actions: ["view", "export"] as const,
      fields: ["*"],
      startsAt,
      endsAt,
      notes: "Owner review requested.",
      mode: "READ_ONLY" as const,
      recordTypes: ["locations", "evidence"] as const,
      idempotencyKey: requestKey
    };
    const requested = await requestSupportGrant(pool, requestInput);
    expect(await requestSupportGrant(pool, requestInput)).toEqual(requested);
    expect(requested).toEqual({
      id: expect.any(String),
      version: 1,
      administrator_id: target.administratorUserId,
      location_ids: [target.locationId],
      actions: ["export", "view"],
      fields: ["*"],
      starts_at: expect.any(String),
      ends_at: expect.any(String),
      state: "requested",
      approved_by: null,
      mode: "READ_ONLY",
      record_types: ["evidence", "locations"],
      notes: "Owner review requested."
    });

    const approvalKey = randomUUID();
    const approvalInput = {
      sessionId: target.ownerSessionId,
      grantId: requested.id,
      expectedVersion: 1,
      startsAt,
      endsAt,
      actions: ["view"],
      fields: ["*"],
      mode: "READ_ONLY",
      recordTypes: ["locations"],
      idempotencyKey: approvalKey
    } as const;
    const approved = await approveOrExtendSupportGrant(pool, approvalInput);
    expect(await approveOrExtendSupportGrant(pool, approvalInput)).toEqual(approved);
    expect(approved).toMatchObject({
      id: requested.id,
      version: 2,
      state: "approved",
      approved_by: target.ownerUserId,
      actions: ["view"],
      record_types: ["locations"]
    });

    const internal = await inspector.query<{
      fields: string[];
      supersedes_grant_id: string | null;
    }>("SELECT fields,supersedes_grant_id FROM bm.support_grants WHERE id=$1", [requested.id]);
    expect(internal.rows[0]).toEqual({ fields: ["public-literal:*"], supersedes_grant_id: null });

    const extensionStart = new Date(Date.parse(endsAt) + 1000).toISOString();
    const extensionEnd = new Date(Date.parse(endsAt) + 600_000).toISOString();
    const extensionKey = randomUUID();
    const extensionInput = {
      sessionId: target.ownerSessionId,
      grantId: requested.id,
      expectedVersion: 2,
      startsAt: extensionStart,
      endsAt: extensionEnd,
      actions: ["view"],
      fields: ["*"],
      mode: "READ_ONLY",
      recordTypes: ["locations"],
      idempotencyKey: extensionKey
    } as const;
    const extension = await approveOrExtendSupportGrant(pool, extensionInput);
    expect(await approveOrExtendSupportGrant(pool, extensionInput)).toEqual(extension);
    expect(extension).toMatchObject({ version: 1, state: "approved", approved_by: target.ownerUserId });
    expect(extension.id).not.toBe(requested.id);
    expect((await inspector.query(
      "SELECT supersedes_grant_id FROM bm.support_grants WHERE id=$1",
      [extension.id]
    )).rows[0]?.supersedes_grant_id).toBe(requested.id);
    expect((await inspector.query(
      "SELECT version,status FROM bm.support_grants WHERE id=$1",
      [requested.id]
    )).rows[0]).toEqual({ version: 2, status: "approved" });

    const ownerRevokeKey = randomUUID();
    const ownerRevokeInput = {
      sessionId: target.ownerSessionId,
      grantId: requested.id,
      expectedVersion: 2,
      notes: "Owner ended the active predecessor early.",
      idempotencyKey: ownerRevokeKey
    } as const;
    const ownerReceipt = await revokeSupportGrant(pool, ownerRevokeInput);
    expect(await revokeSupportGrant(pool, ownerRevokeInput)).toEqual(ownerReceipt);
    await expect(resolvePolicyContext(pool, target.administratorUserId, {
      selectedTenantId: target.tenantId,
      supportGrantId: requested.id
    })).rejects.toThrow("Support grant is not active");

    const audit = await inspector.query<{ action: string; actor_id: string; record_id: string }>(
      `SELECT action,actor_id,record_id FROM bm.audit_events
        WHERE record_type='support_grant' AND record_id=ANY($1::uuid[])
        ORDER BY recorded_at,id`,
      [[requested.id, extension.id]]
    );
    expect(audit.rows).toHaveLength(4);
    expect(audit.rows).toEqual(expect.arrayContaining([
      { action: "support_grant.requested", actor_id: target.administratorUserId, record_id: requested.id },
      { action: "support_grant.approved", actor_id: target.ownerUserId, record_id: requested.id },
      { action: "support_grant.extended", actor_id: target.ownerUserId, record_id: extension.id },
      { action: "support_grant.revoked", actor_id: target.ownerUserId, record_id: requested.id }
    ]));
    const evidenceCounts = await inspector.query<{
      history_count: number;
      audit_count: number;
      outbox_count: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM bm.support_grant_history
           WHERE support_grant_id=ANY($1::uuid[])) AS history_count,
         (SELECT count(*)::int FROM bm.audit_events
           WHERE record_type='support_grant' AND record_id=ANY($1::uuid[])) AS audit_count,
         (SELECT count(*)::int FROM bm.outbox_events
           WHERE aggregate_type='support_grant' AND aggregate_id=ANY($1::uuid[])) AS outbox_count`,
      [[requested.id, extension.id]]
    );
    expect(evidenceCounts.rows[0]).toEqual({ history_count: 4, audit_count: 4, outbox_count: 4 });

    await inspector.query(
      `UPDATE bm.support_grants SET ends_at=statement_timestamp()-interval '1 second'
       WHERE id=$1`,
      [extension.id]
    ).catch((error: unknown) => expect(String(error)).toContain("immutable"));
  });

  it("enforces independent passkey approval and exact administrator self-relinquish", async () => {
    const target = await fixture("support-authority");
    const startsAt = new Date(Date.now() - 60_000).toISOString();
    const endsAt = new Date(Date.now() + 600_000).toISOString();
    const requested = await requestSupportGrant(pool, {
      sessionId: target.administratorSessionId,
      administratorId: target.administratorUserId,
      locationIds: [target.locationId],
      actions: ["view"],
      fields: ["name"],
      startsAt,
      endsAt,
      mode: "READ_ONLY",
      recordTypes: ["locations"],
      idempotencyKey: randomUUID()
    });
    const otpOwnerSession = await session(target.ownerUserId, target.tenantId, null, "email_otp");
    await expect(approveOrExtendSupportGrant(pool, {
      sessionId: otpOwnerSession,
      grantId: requested.id,
      expectedVersion: 1,
      startsAt,
      endsAt,
      actions: ["view"],
      fields: ["name"],
      mode: "READ_ONLY",
      recordTypes: ["locations"],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });

    const administratorTenantSession = await session(
      target.administratorUserId,
      target.tenantId,
      null,
      "passkey"
    );
    const wrongAdministratorId = await identity("support-authority-wrong-administrator");
    await pool.query(
      "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)",
      [wrongAdministratorId]
    );
    const wrongAdministratorSession = await session(
      wrongAdministratorId,
      target.tenantId,
      null,
      "passkey"
    );
    await expect(revokeSupportGrant(pool, {
      sessionId: wrongAdministratorSession,
      grantId: requested.id,
      expectedVersion: 1,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    const revokeKey = randomUUID();
    const receipt = await revokeSupportGrant(pool, {
      sessionId: administratorTenantSession,
      grantId: requested.id,
      expectedVersion: 1,
      notes: "No longer needed.",
      idempotencyKey: revokeKey
    });
    expect(receipt).toEqual({
      id: requested.id,
      version: 2,
      status: "cancelled",
      request_id: expect.any(String)
    });
    expect(await revokeSupportGrant(pool, {
      sessionId: administratorTenantSession,
      grantId: requested.id,
      expectedVersion: 1,
      notes: "No longer needed.",
      idempotencyKey: revokeKey
    })).toEqual(receipt);
    const row = await inspector.query<{
      revoked_by_user_id: string;
      revoked_by_membership_id: string | null;
      revoked_actor_kind: string;
    }>(
      `SELECT revoked_by_user_id,revoked_by_membership_id,revoked_actor_kind
         FROM bm.support_grants WHERE id=$1`,
      [requested.id]
    );
    expect(row.rows[0]).toEqual({
      revoked_by_user_id: target.administratorUserId,
      revoked_by_membership_id: null,
      revoked_actor_kind: "support"
    });
    const selfRelinquishAudit = await inspector.query<{
      actor_id: string;
      actor_representation: string;
    }>(
      `SELECT actor_id,details->>'actor_representation' AS actor_representation
         FROM bm.audit_events
        WHERE record_type='support_grant' AND record_id=$1 AND action='support_grant.revoked'`,
      [requested.id]
    );
    expect(selfRelinquishAudit.rows[0]).toEqual({
      actor_id: target.administratorUserId,
      actor_representation: "platform_administrator"
    });
  });

  it("denies spoofed, mixed-tenant, broadened, self-approved, and support-context commands", async () => {
    const target = await fixture("support-negative");
    const foreign = await fixture("support-negative-foreign");
    const startsAt = new Date(Date.now() - 60_000).toISOString();
    const endsAt = new Date(Date.now() + 600_000).toISOString();
    const base = {
      sessionId: target.administratorSessionId,
      administratorId: target.administratorUserId,
      actions: ["view"] as const,
      fields: ["name"],
      startsAt,
      endsAt,
      mode: "READ_ONLY" as const,
      recordTypes: ["locations"] as const
    };
    await expect(requestSupportGrant(pool, {
      ...base,
      administratorId: foreign.administratorUserId,
      locationIds: [target.locationId],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await expect(requestSupportGrant(pool, {
      ...base,
      locationIds: [target.locationId, foreign.locationId],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM404" });
    await expect(requestSupportGrant(pool, {
      ...base,
      locationIds: [randomUUID()],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM404" });

    const idempotencyKey = randomUUID();
    const requested = await requestSupportGrant(pool, {
      ...base,
      locationIds: [target.locationId],
      idempotencyKey
    });
    await expect(requestSupportGrant(pool, {
      ...base,
      locationIds: [target.locationId],
      fields: ["timezone"],
      idempotencyKey
    })).rejects.toMatchObject({ code: "BM409" });
    await expect(approveOrExtendSupportGrant(pool, {
      sessionId: target.ownerSessionId,
      grantId: requested.id,
      expectedVersion: 1,
      startsAt,
      endsAt,
      actions: ["view"],
      fields: ["name"],
      mode: "READ_ONLY",
      recordTypes: ["locations", "payroll"],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM422" });
    await expect(approveOrExtendSupportGrant(pool, {
      sessionId: foreign.ownerSessionId,
      grantId: requested.id,
      expectedVersion: 1,
      startsAt,
      endsAt,
      actions: ["view"],
      fields: ["name"],
      mode: "READ_ONLY",
      recordTypes: ["locations"],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM404" });

    const approved = await approveOrExtendSupportGrant(pool, {
      sessionId: target.ownerSessionId,
      grantId: requested.id,
      expectedVersion: 1,
      startsAt,
      endsAt,
      actions: ["view"],
      fields: ["name"],
      mode: "READ_ONLY",
      recordTypes: ["locations"],
      idempotencyKey: randomUUID()
    });
    const supportSessionId = await session(
      target.administratorUserId,
      target.tenantId,
      approved.id,
      "passkey"
    );
    const another = await requestSupportGrant(pool, {
      ...base,
      locationIds: [target.locationId],
      idempotencyKey: randomUUID()
    });
    await expect(approveOrExtendSupportGrant(pool, {
      sessionId: supportSessionId,
      grantId: another.id,
      expectedVersion: 1,
      startsAt,
      endsAt,
      actions: ["view"],
      fields: ["name"],
      mode: "READ_ONLY",
      recordTypes: ["locations"],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });

    await pool.query(
      "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)",
      [target.ownerUserId]
    );
    const selfRequested = await requestSupportGrant(pool, {
      sessionId: target.ownerSessionId,
      administratorId: target.ownerUserId,
      locationIds: [target.locationId],
      actions: ["view"],
      fields: ["name"],
      startsAt,
      endsAt,
      mode: "READ_ONLY",
      recordTypes: ["locations"],
      idempotencyKey: randomUUID()
    });
    await expect(approveOrExtendSupportGrant(pool, {
      sessionId: target.ownerSessionId,
      grantId: selfRequested.id,
      expectedVersion: 1,
      startsAt,
      endsAt,
      actions: ["view"],
      fields: ["name"],
      mode: "READ_ONLY",
      recordTypes: ["locations"],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await pool.query(
      "UPDATE bm_auth.platform_administrators SET status='suspended' WHERE user_id=$1",
      [target.administratorUserId]
    );
    await expect(requestSupportGrant(pool, {
      ...base,
      locationIds: [target.locationId],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
  });

  it("denies direct application DML and emits one frozen event per command", async () => {
    const target = await fixture("support-boundary");
    const startsAt = new Date(Date.now() - 60_000).toISOString();
    const endsAt = new Date(Date.now() + 600_000).toISOString();
    const key = randomUUID();
    const grant = await requestSupportGrant(pool, {
      sessionId: target.administratorSessionId,
      administratorId: target.administratorUserId,
      locationIds: [target.locationId],
      actions: ["view"],
      fields: ["name"],
      startsAt,
      endsAt,
      mode: "READ_ONLY",
      recordTypes: ["locations"],
      idempotencyKey: key
    });
    await expect(pool.query(
      "UPDATE bm.support_grants SET notes='forged' WHERE id=$1",
      [grant.id]
    )).rejects.toMatchObject({ code: "42501" });
    const events = await inspector.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM bm.outbox_events
        WHERE aggregate_type='support_grant' AND aggregate_id=$1 ORDER BY aggregate_version`,
      [grant.id]
    );
    expect(events.rows).toHaveLength(1);
    expect(Object.keys(events.rows[0]?.payload ?? {}).sort()).toEqual([
      "administrator_id", "ends_at", "grant_id", "mode", "starts_at", "state", "version"
    ]);
    const audit = await inspector.query<{ details: Record<string, unknown> }>(
      "SELECT details FROM bm.audit_events WHERE record_id=$1 ORDER BY recorded_at,id",
      [grant.id]
    );
    expect(audit.rows[0]?.details).toMatchObject({
      actor_representation: "platform_administrator",
      administrator_id: target.administratorUserId,
      old: null,
      new: {
        administrator_id: target.administratorUserId,
        state: "requested",
        record_types: ["locations"]
      }
    });
    const targetPlan = await inspector.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (COSTS OFF)
       SELECT 1 FROM bm.support_grants
        WHERE tenant_id=$1 AND id=$2
        FOR UPDATE`,
      [target.tenantId, grant.id]
    );
    const planText = targetPlan.rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(planText).toContain("LockRows");
    expect(planText).toContain("id =");

    const tableBoundary = await inspector.query<{
      application_dml_denied: boolean;
      worker_dml_denied: boolean;
      rls_complete: boolean;
    }>(
      `SELECT
         NOT (has_table_privilege('bm_app','bm.support_grants','INSERT') OR
              has_table_privilege('bm_app','bm.support_grants','UPDATE') OR
              has_table_privilege('bm_app','bm.support_grants','DELETE') OR
              has_table_privilege('bm_app','bm.support_grant_history','INSERT') OR
              has_table_privilege('bm_app','bm.support_grant_history','UPDATE') OR
              has_table_privilege('bm_app','bm.support_grant_history','DELETE')) AS application_dml_denied,
         NOT (has_table_privilege('bm_worker','bm.support_grants','INSERT') OR
              has_table_privilege('bm_worker','bm.support_grants','UPDATE') OR
              has_table_privilege('bm_worker','bm.support_grants','DELETE') OR
              has_table_privilege('bm_worker','bm.support_grant_history','INSERT') OR
              has_table_privilege('bm_worker','bm.support_grant_history','UPDATE') OR
              has_table_privilege('bm_worker','bm.support_grant_history','DELETE')) AS worker_dml_denied,
         (SELECT bool_and(relrowsecurity AND relforcerowsecurity)
            FROM pg_class
           WHERE oid IN ('bm.support_grants'::regclass,'bm.support_grant_history'::regclass)) AS rls_complete`
    );
    expect(tableBoundary.rows[0]).toEqual({
      application_dml_denied: true,
      worker_dml_denied: true,
      rls_complete: true
    });

    const functions = await inspector.query<{
      proname: string;
      owner: string;
      prosecdef: boolean;
      fixed_search_path: boolean;
      public_execute: boolean;
      worker_execute: boolean;
      application_execute: boolean;
    }>(
      `SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef,
              p.proconfig @> ARRAY['search_path=pg_catalog'] AS fixed_search_path,
              COALESCE(p.proacl::text,'') ~ '(^|[,{])=X/' AS public_execute,
              has_function_privilege('bm_worker',p.oid,'EXECUTE') AS worker_execute,
              has_function_privilege('bm_app',p.oid,'EXECUTE') AS application_execute
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='bm' AND p.proname=ANY($1::name[])
        ORDER BY p.proname`,
      [[
        "approve_or_extend_support_grant", "guard_bm011_support_grant_update",
        "request_support_grant", "resolve_support_request_tenant",
        "revoke_support_grant", "seed_primary_owner_bm011_grants",
        "support_internal_actions", "support_internal_features", "support_internal_fields",
        "support_management_authorized", "support_public_grant", "support_scope_authorized",
        "support_scope_allows", "support_session", "write_support_change"
      ]]
    );
    expect(functions.rows).toHaveLength(15);
    const applicationEntryPoints = new Set([
      "approve_or_extend_support_grant", "request_support_grant",
      "resolve_support_request_tenant", "revoke_support_grant", "support_scope_allows"
    ]);
    for (const entry of functions.rows) {
      expect(entry).toMatchObject({
        owner: "bm_queue_executor",
        prosecdef: true,
        fixed_search_path: true,
        public_execute: false,
        worker_execute: false,
        application_execute: applicationEntryPoints.has(entry.proname)
      });
    }
  });

  it("requires a partner's current explicit support-management delegation and scope ceiling", async () => {
    const target = await fixture("support-delegated-partner");
    const partnerUserId = await identity("support-delegated-partner-user");
    const partnerMembershipId = await addTenantMembership(pool, {
      tenantId: target.tenantId,
      actorUserId: target.ownerUserId,
      subjectUserId: partnerUserId,
      role: "partner",
      idempotencyKey: randomUUID()
    });
    await restrictPartner(pool, { tenantId: target.tenantId, ownerUserId: target.ownerUserId, membershipId: partnerMembershipId });
    const supportPermissionId = await delegatePermission(pool, {
      tenantId: target.tenantId,
      actorUserId: target.ownerUserId,
      subjectMembershipId: partnerMembershipId,
      grant: {
        locationId: null,
        feature: "support_grants",
        actions: ["approve", "cancel"],
        fields: ["support_grant"],
        canDelegate: false
      },
      idempotencyKey: randomUUID()
    });
    const partnerSessionId = await session(partnerUserId, target.tenantId, null, "passkey");
    const startsAt = new Date(Date.now() - 60_000).toISOString();
    const endsAt = new Date(Date.now() + 600_000).toISOString();
    const requestGrant = () => requestSupportGrant(pool, {
      sessionId: target.administratorSessionId,
      administratorId: target.administratorUserId,
      locationIds: [target.locationId],
      actions: ["view"],
      fields: ["name"],
      startsAt,
      endsAt,
      mode: "READ_ONLY",
      recordTypes: ["locations"],
      idempotencyKey: randomUUID()
    });
    const requested = await requestGrant();
    const approvalKey = randomUUID();
    const approvalInput = {
      sessionId: partnerSessionId,
      grantId: requested.id,
      expectedVersion: 1,
      startsAt,
      endsAt,
      actions: ["view"],
      fields: ["name"],
      mode: "READ_ONLY",
      recordTypes: ["locations"],
      idempotencyKey: approvalKey
    } as const;
    await expect(approveOrExtendSupportGrant(pool, approvalInput))
      .resolves.toMatchObject({ state: "approved", approved_by: partnerUserId });

    const aboutGrant = await inspector.query<{ id: string; version: number }>(
      `SELECT id,version FROM bm.permission_grants
        WHERE tenant_id=$1 AND membership_id=$2 AND feature='about'
          AND revoked_at IS NULL`,
      [target.tenantId, partnerMembershipId]
    );
    await revokePermission(pool, {
      tenantId: target.tenantId,
      actorUserId: target.ownerUserId,
      grantId: String(aboutGrant.rows[0]?.id),
      expectedVersion: Number(aboutGrant.rows[0]?.version),
      idempotencyKey: randomUUID()
    });
    await expect(approveOrExtendSupportGrant(pool, approvalInput))
      .rejects.toMatchObject({ code: "42501" });

    await revokePermission(pool, {
      tenantId: target.tenantId,
      actorUserId: target.ownerUserId,
      grantId: supportPermissionId,
      expectedVersion: 1,
      idempotencyKey: randomUUID()
    });
    const afterRevocation = await requestGrant();
    await expect(approveOrExtendSupportGrant(pool, {
      sessionId: partnerSessionId,
      grantId: afterRevocation.id,
      expectedVersion: 1,
      startsAt,
      endsAt,
      actions: ["view"],
      fields: ["name"],
      mode: "READ_ONLY",
      recordTypes: ["locations"],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
  });
});
