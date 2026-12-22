import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  applyScheduleOverride,
  assignLocation,
  changeMembership,
  createDatabasePool,
  createScheduleVersion,
  createTemporaryCoverageGrant,
  createTenantFoundation,
  delegatePermission,
  getScheduleVersionState,
  inspectScheduleOverlaps,
  listDatedShiftAssignments,
  listOwnPublishedShiftAssignments,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  putShiftTemplate,
  resolvePolicyContext,
  revokePermission,
  revokeShiftAssignment,
  revokeTemporaryCoverageGrant,
  updateScheduleLocationSettings,
  withTenantTransaction,
  type PublishedAssignmentInput
} from "@bm/database";
import {
  approveSupportGrant,
  requestSupportGrant,
  revokeSupportGrant
} from "../legacy-support-fixture.js";
import { restrictPartner } from "../support/restricted-partner.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const testMigrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (testDatabaseUrl === undefined || testMigrationDatabaseUrl === undefined) {
  throw new Error("TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL are required.");
}
const pool = createDatabasePool(testDatabaseUrl);
const inspector = createDatabasePool(testMigrationDatabaseUrl);

interface Actor {
  readonly userId: string;
  readonly membershipId: string;
  readonly sessionId: string;
  readonly employeeLocationId?: string;
}

interface Fixture {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly locationA: string;
  readonly locationB: string;
  readonly owner: Actor;
}

async function session(userId: string, tenantId: string, supportGrantId?: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id, user_id, token, expires_at, auth_method, authenticated_at,
        selected_tenant_id, selected_support_grant_id)
     VALUES ($1, $2, $3, statement_timestamp() + interval '4 hours', 'passkey',
             statement_timestamp(), $4, $5)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenantId, supportGrantId ?? null]
  );
  return id;
}

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true
  });
}

async function fixture(label: string): Promise<Fixture> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationA = randomUUID();
  const locationB = randomUUID();
  await createTenantFoundation(pool, {
    tenantId, legalEntityId, locationId: locationA,
    tenantName: `Synthetic ${label} tenant`, legalEntityName: `Synthetic ${label} entity`,
    locationName: `Synthetic ${label} A`, locationType: "gas_station",
    timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
    pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
  });
  await withTenantTransaction(pool, tenantId, (client) => client.query(
    `INSERT INTO bm.locations
       (tenant_id, id, legal_entity_id, name, location_type, timezone, currency,
        currency_precision, pnc_window_cutoff, business_day_cutoff)
     VALUES ($1,$2,$3,$4,'restaurant','America/New_York','USD',2,'22:00','04:00')`,
    [tenantId, locationB, legalEntityId, `Synthetic ${label} B`]
  ));
  const ownerUserId = await identity(`${label}-owner`);
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
  return {
    tenantId, legalEntityId, locationA, locationB,
    owner: {
      userId: ownerUserId, membershipId: ownerMembershipId,
      sessionId: await session(ownerUserId, tenantId)
    }
  };
}

async function actor(
  target: Fixture,
  role: "partner" | "manager" | "employee",
  label: string,
  locationId?: string
): Promise<Actor> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId, actorUserId: target.owner.userId,
    subjectUserId: userId, role, idempotencyKey: randomUUID()
  });
  if (role === "partner") await restrictPartner(pool, { tenantId: target.tenantId, ownerUserId: target.owner.userId, membershipId });
  let employeeLocationId: string | undefined;
  if (locationId !== undefined) {
    employeeLocationId = await assignLocation(pool, {
      tenantId: target.tenantId, actorUserId: target.owner.userId,
      membershipId, locationId, role: role === "manager" ? "manager" : "employee",
      activeFrom: "2020-01-01", idempotencyKey: randomUUID()
    });
  }
  return {
    userId, membershipId, sessionId: await session(userId, target.tenantId),
    ...(employeeLocationId === undefined ? {} : { employeeLocationId })
  };
}

async function grantSchedules(
  target: Fixture,
  subjectMembershipId: string,
  locationId: string | null,
  actions: readonly ("view" | "create" | "edit" | "cancel" | "approve" | "export" | "manage_settings")[] =
    ["view", "create", "edit", "cancel", "approve", "manage_settings"],
  canDelegate = false
): Promise<string> {
  return delegatePermission(pool, {
    tenantId: target.tenantId, actorUserId: target.owner.userId,
    subjectMembershipId,
    grant: {
      locationId, feature: "schedules", actions, fields: ["*"], canDelegate
    },
    idempotencyKey: randomUUID()
  });
}

async function coverageEvidence(target: Fixture): Promise<{
  readonly grants: number; readonly audits: number; readonly events: number; readonly idempotency: number;
}> {
  const evidence = await inspector.query<{
    grants: number; audits: number; events: number; idempotency: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM bm.temporary_coverage_grants WHERE tenant_id = $1) AS grants,
       (SELECT count(*)::int FROM bm.audit_events
         WHERE tenant_id = $1 AND action = 'schedule.coverage.created') AS audits,
       (SELECT count(*)::int FROM bm.outbox_events
         WHERE tenant_id = $1 AND event_type = 'access.changed.v1'
           AND aggregate_type = 'access') AS events,
       (SELECT count(*)::int FROM bm.idempotency_records
         WHERE tenant_id = $1 AND operation = 'schedule.coverage.create') AS idempotency`,
    [target.tenantId]
  );
  const row = evidence.rows[0];
  if (row === undefined) throw new Error("Coverage evidence query returned no row.");
  return row;
}

async function draftWithTemplate(
  target: Fixture,
  context: { readonly sessionId: string },
  locationId = target.locationA
): Promise<{ scheduleVersionId: string; scheduleVersion: number; shiftTemplateId: string }> {
  const created = await createScheduleVersion(pool, {
    ...context, locationId, label: "Synthetic dated week", idempotencyKey: randomUUID()
  });
  const template = await putShiftTemplate(pool, {
    ...context, scheduleVersionId: created.scheduleVersionId,
    expectedScheduleVersion: created.version, expectedTemplateVersion: 0,
    label: "Day shift", roleLabel: "Cashier", localStartTime: "06:00",
    localEndTime: "18:00", endDayOffset: 0, recurrenceDays: [1, 2, 3, 4, 5],
    recurrenceStartDate: "2026-09-14", recurrenceEndDate: "2026-09-18",
    responsibilities: ["safe_drops", "pos_report"], idempotencyKey: randomUUID()
  });
  return {
    scheduleVersionId: created.scheduleVersionId,
    scheduleVersion: template.scheduleVersion,
    shiftTemplateId: template.shiftTemplateId
  };
}

function ordinaryAssignment(
  employeeLocationId: string,
  shiftTemplateId?: string,
  overrides: Partial<PublishedAssignmentInput> = {}
): PublishedAssignmentInput {
  return {
    employeeLocationId,
    ...(shiftTemplateId === undefined ? {} : { shiftTemplateId }),
    localDate: "2026-09-14",
    localStartAt: "2026-09-14T06:00:00",
    localEndAt: "2026-09-14T18:00:00",
    resolvedStartAt: "2026-09-14T10:00:00Z",
    resolvedEndAt: "2026-09-14T22:00:00Z",
    startUtcOffsetSeconds: -14400,
    endUtcOffsetSeconds: -14400,
    responsibilities: ["safe_drops", "pos_report"],
    overlapApproved: false,
    ...overrides
  };
}

async function publishedFixture(label: string): Promise<{
  target: Fixture;
  employee: Actor;
  scheduleVersionId: string;
  scheduleVersion: number;
  assignmentId: string;
}> {
  const target = await fixture(label);
  const employee = await actor(target, "employee", `${label}-employee`, target.locationA);
  if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
  const draft = await draftWithTemplate(target, target.owner);
  const published = await publishScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    scheduleVersionId: draft.scheduleVersionId,
    expectedScheduleVersion: draft.scheduleVersion,
    assignments: [ordinaryAssignment(employee.employeeLocationId, draft.shiftTemplateId)],
    idempotencyKey: randomUUID()
  });
  const assignmentId = published.assignmentIds[0];
  if (assignmentId === undefined) throw new Error("Published assignment missing.");
  return {
    target, employee, scheduleVersionId: draft.scheduleVersionId,
    scheduleVersion: published.version, assignmentId
  };
}

beforeAll(async () => {
  expect((await inspector.query<{ server_version: string }>("SHOW server_version")).rows[0]?.server_version)
    .toContain("18.6");
});

afterAll(async () => {
  await Promise.all([pool.end(), inspector.end()]);
});

describe("MG-03 authority and tenant boundaries", () => {
  it("derives actor/tenant from the authenticated session and hides foreign tenant IDs", async () => {
    const first = await fixture("isolation-a");
    const second = await fixture("isolation-b");
    await expect(createScheduleVersion(pool, {
      sessionId: first.owner.sessionId, locationId: second.locationA,
      label: "Foreign", idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM404" });
    await expect(createScheduleVersion(pool, {
      sessionId: first.owner.sessionId, locationId: randomUUID(),
      label: "Unknown", idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM404" });
    expect(await listDatedShiftAssignments(pool, {
      sessionId: first.owner.sessionId, locationId: second.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-20"
    })).toBeNull();
  });

  it("enforces partner delegation and manager exact-location schedule grants", async () => {
    const target = await fixture("delegation");
    const partner = await actor(target, "partner", "delegated-partner");
    const manager = await actor(target, "manager", "delegated-manager", target.locationA);
    const managerWithoutGrant = await actor(target, "manager", "plain-manager", target.locationA);
    await expect(createScheduleVersion(pool, {
      sessionId: partner.sessionId, locationId: target.locationA,
      label: "Denied", idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await grantSchedules(target, partner.membershipId, null);
    await grantSchedules(target, manager.membershipId, target.locationA);
    await expect(createScheduleVersion(pool, {
      sessionId: partner.sessionId, locationId: target.locationB,
      label: "Partner delegated", idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ status: "draft" });
    await expect(createScheduleVersion(pool, {
      sessionId: manager.sessionId, locationId: target.locationA,
      label: "Manager exact", idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ status: "draft" });
    await expect(createScheduleVersion(pool, {
      sessionId: manager.sessionId, locationId: target.locationB,
      label: "Wrong location", idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await expect(createScheduleVersion(pool, {
      sessionId: managerWithoutGrant.sessionId, locationId: target.locationA,
      label: "Missing delegation", idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
  });

  it("honors explicit exact-location partner grants without a manager assignment", async () => {
    const target = await fixture("scoped-partner");
    const partner = await actor(target, "partner", "scoped-partner-actor");
    const employeeA = await actor(target, "employee", "scoped-partner-employee-a", target.locationA);
    const employeeB = await actor(target, "employee", "scoped-partner-employee-b", target.locationB);
    if (employeeA.employeeLocationId === undefined || employeeB.employeeLocationId === undefined) {
      throw new Error("Employee locations missing.");
    }
    const grantId = await grantSchedules(target, partner.membershipId, target.locationA);
    expect((await resolvePolicyContext(pool, partner.userId, {
      selectedTenantId: target.tenantId
    })).grants).toContainEqual(expect.objectContaining({
      locationId: target.locationA, feature: "schedules"
    }));

    const draftA = await draftWithTemplate(target, partner, target.locationA);
    await expect(createScheduleVersion(pool, {
      sessionId: partner.sessionId, locationId: target.locationB,
      label: "Partner wrong location", idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await expect(publishScheduleVersion(pool, {
      sessionId: partner.sessionId, scheduleVersionId: draftA.scheduleVersionId,
      expectedScheduleVersion: draftA.scheduleVersion,
      assignments: [ordinaryAssignment(employeeA.employeeLocationId, draftA.shiftTemplateId)],
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ status: "published" });

    const draftB = await draftWithTemplate(target, target.owner, target.locationB);
    await expect(publishScheduleVersion(pool, {
      sessionId: partner.sessionId, scheduleVersionId: draftB.scheduleVersionId,
      expectedScheduleVersion: draftB.scheduleVersion,
      assignments: [ordinaryAssignment(employeeB.employeeLocationId, draftB.shiftTemplateId)],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });

    await revokePermission(pool, {
      tenantId: target.tenantId, actorUserId: target.owner.userId,
      grantId, expectedVersion: 1, idempotencyKey: randomUUID()
    });
    await expect(createScheduleVersion(pool, {
      sessionId: partner.sessionId, locationId: target.locationA,
      label: "Revoked partner", idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    expect((await resolvePolicyContext(pool, partner.userId, {
      selectedTenantId: target.tenantId
    })).grants.some((grant) => grant.feature === "schedules")).toBe(false);
  });

  it("retains tenant-wide partner delegation while denying undelegated partners", async () => {
    const target = await fixture("tenant-partner");
    const delegated = await actor(target, "partner", "tenant-partner-delegated");
    const undelegated = await actor(target, "partner", "tenant-partner-plain");
    await grantSchedules(target, delegated.membershipId, null);
    for (const locationId of [target.locationA, target.locationB]) {
      await expect(createScheduleVersion(pool, {
        sessionId: delegated.sessionId, locationId,
        label: `Tenant partner ${locationId}`, idempotencyKey: randomUUID()
      })).resolves.toMatchObject({ status: "draft" });
    }
    await expect(createScheduleVersion(pool, {
      sessionId: undelegated.sessionId, locationId: target.locationA,
      label: "No implicit partner schedule authority", idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
  });

  it("denies employee, unassigned, and platform-administrator-only writes", async () => {
    const target = await fixture("denials");
    const employee = await actor(target, "employee", "denied-employee", target.locationA);
    const unassignedUser = await identity("unassigned");
    const unassignedSession = await session(unassignedUser, target.tenantId);
    const administratorUser = await identity("platform-admin");
    await pool.query(
      "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorUser]
    );
    const administratorSession = await session(administratorUser, target.tenantId);
    for (const sessionId of [employee.sessionId, unassignedSession, administratorSession]) {
      await expect(createScheduleVersion(pool, {
        sessionId, locationId: target.locationA, label: "Denied",
        idempotencyKey: randomUUID()
      })).rejects.toMatchObject({ code: "42501" });
    }
  });

  it("honors exact READ_ONLY/FULL support scope and immediate revocation", async () => {
    const target = await fixture("support");
    const draft = await createScheduleVersion(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      label: "Support-readable draft", idempotencyKey: randomUUID()
    });
    const administratorUserId = await identity("scoped-support-admin");
    await pool.query(
      "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorUserId]
    );
    const startsAt = new Date(Date.now() - 60_000);
    const endsAt = new Date(Date.now() + 3_600_000);
    const readOnlyGrantId = await requestSupportGrant(pool, {
      tenantId: target.tenantId, administratorUserId, mode: "READ_ONLY",
      locations: [target.locationA], features: ["schedules"], actions: ["view"],
      fields: ["schedule"], startsAt, endsAt, idempotencyKey: randomUUID()
    });
    await approveSupportGrant(pool, {
      tenantId: target.tenantId, grantId: readOnlyGrantId,
      ownerUserId: target.owner.userId, authMethod: "passkey",
      expectedVersion: 1, idempotencyKey: randomUUID()
    });
    const readOnlySession = await session(administratorUserId, target.tenantId, readOnlyGrantId);
    await expect(getScheduleVersionState(pool, {
      sessionId: readOnlySession, supportGrantId: readOnlyGrantId,
      scheduleVersionId: draft.scheduleVersionId
    })).resolves.toMatchObject({ scheduleVersionId: draft.scheduleVersionId });
    await expect(createScheduleVersion(pool, {
      sessionId: readOnlySession, supportGrantId: readOnlyGrantId,
      locationId: target.locationA, label: "Denied support mutation",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await revokeSupportGrant(pool, {
      tenantId: target.tenantId, grantId: readOnlyGrantId,
      ownerUserId: target.owner.userId, expectedVersion: 2,
      idempotencyKey: randomUUID()
    });
    expect(await getScheduleVersionState(pool, {
      sessionId: readOnlySession, supportGrantId: readOnlyGrantId,
      scheduleVersionId: draft.scheduleVersionId
    })).toBeNull();

    const fullGrantId = await requestSupportGrant(pool, {
      tenantId: target.tenantId, administratorUserId, mode: "FULL",
      locations: [target.locationA], features: ["schedules"], actions: ["view", "create"],
      fields: ["schedule"], startsAt, endsAt, idempotencyKey: randomUUID()
    });
    await approveSupportGrant(pool, {
      tenantId: target.tenantId, grantId: fullGrantId,
      ownerUserId: target.owner.userId, authMethod: "passkey",
      expectedVersion: 1, idempotencyKey: randomUUID()
    });
    const fullSession = await session(administratorUserId, target.tenantId, fullGrantId);
    await expect(createScheduleVersion(pool, {
      sessionId: fullSession, supportGrantId: fullGrantId,
      locationId: target.locationA, label: "Scoped support draft",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ status: "draft" });
    await expect(createScheduleVersion(pool, {
      sessionId: fullSession, supportGrantId: fullGrantId,
      locationId: target.locationB, label: "Wrong support location",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
  });

  it("enforces same-location employee identity during atomic publish", async () => {
    const target = await fixture("same-location");
    const employeeA = await actor(target, "employee", "employee-a", target.locationA);
    const employeeB = await actor(target, "employee", "employee-b", target.locationB);
    if (employeeA.employeeLocationId === undefined || employeeB.employeeLocationId === undefined) {
      throw new Error("Employee locations missing.");
    }
    const draft = await draftWithTemplate(target, target.owner);
    await expect(publishScheduleVersion(pool, {
      sessionId: target.owner.sessionId,
      scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.scheduleVersion,
      assignments: [
        ordinaryAssignment(employeeA.employeeLocationId, draft.shiftTemplateId),
        ordinaryAssignment(employeeB.employeeLocationId, draft.shiftTemplateId, {
          localDate: "2026-09-15", localStartAt: "2026-09-15T06:00:00",
          localEndAt: "2026-09-15T18:00:00", resolvedStartAt: "2026-09-15T10:00:00Z",
          resolvedEndAt: "2026-09-15T22:00:00Z"
        })
      ],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM422" });
    const counts = await inspector.query<{ assignments: number; status: string; version: number }>(
      `SELECT (SELECT count(*)::int FROM bm.shift_assignments WHERE schedule_version_id = $1) AS assignments,
              status, version FROM bm.schedule_versions WHERE id = $1`,
      [draft.scheduleVersionId]
    );
    expect(counts.rows[0]).toEqual({ assignments: 0, status: "draft", version: draft.scheduleVersion });
  });
});

describe("MG-03 publication, time snapshots, and immutable history", () => {
  it("publishes same-day and overnight assignments atomically with grace/config snapshots", async () => {
    const target = await fixture("ordinary-overnight");
    const employee = await actor(target, "employee", "night-employee", target.locationA);
    if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    await updateScheduleLocationSettings(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      expectedVersion: 0, graceBeforeSeconds: 1200, graceAfterSeconds: 2700,
      idempotencyKey: randomUUID()
    });
    const draft = await draftWithTemplate(target, target.owner);
    const published = await publishScheduleVersion(pool, {
      sessionId: target.owner.sessionId,
      scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.scheduleVersion,
      assignments: [
        ordinaryAssignment(employee.employeeLocationId, draft.shiftTemplateId),
        ordinaryAssignment(employee.employeeLocationId, draft.shiftTemplateId, {
          localDate: "2026-09-15", localStartAt: "2026-09-15T22:00:00",
          localEndAt: "2026-09-16T06:00:00", resolvedStartAt: "2026-09-16T02:00:00Z",
          resolvedEndAt: "2026-09-16T10:00:00Z", responsibilities: ["overnight_close"]
        })
      ],
      idempotencyKey: randomUUID()
    });
    expect(published.assignmentIds).toHaveLength(2);
    const rows = await listDatedShiftAssignments(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-20"
    });
    expect(rows).toHaveLength(2);
    expect(rows?.[0]).toMatchObject({
      timezone: "America/New_York", graceBeforeSeconds: 1200, graceAfterSeconds: 2700
    });
    expect(rows?.[1]).toMatchObject({
      localDate: "2026-09-15", localEndAt: "2026-09-16T06:00:00"
    });
    const own = await listOwnPublishedShiftAssignments(pool, {
      sessionId: employee.sessionId, fromDate: "2026-09-14", throughDate: "2026-09-20"
    });
    expect(own).toHaveLength(2);
  });

  it("rejects nonexistent DST time and accepts an explicitly resolved ambiguous time", async () => {
    const target = await fixture("dst");
    const employee = await actor(target, "employee", "dst-employee", target.locationA);
    if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    const spring = await draftWithTemplate(target, target.owner);
    await expect(publishScheduleVersion(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: spring.scheduleVersionId,
      expectedScheduleVersion: spring.scheduleVersion,
      assignments: [ordinaryAssignment(employee.employeeLocationId, spring.shiftTemplateId, {
        localDate: "2026-03-08", localStartAt: "2026-03-08T02:30:00",
        localEndAt: "2026-03-08T04:00:00", resolvedStartAt: "2026-03-08T07:30:00Z",
        resolvedEndAt: "2026-03-08T08:00:00Z", startUtcOffsetSeconds: -18000,
        endUtcOffsetSeconds: -14400
      })], idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM422" });

    const fall = await draftWithTemplate(target, target.owner);
    await expect(publishScheduleVersion(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: fall.scheduleVersionId,
      expectedScheduleVersion: fall.scheduleVersion,
      assignments: [ordinaryAssignment(employee.employeeLocationId, fall.shiftTemplateId, {
        localDate: "2026-11-01", localStartAt: "2026-11-01T01:30:00",
        localEndAt: "2026-11-01T02:30:00", resolvedStartAt: "2026-11-01T05:30:00Z",
        resolvedEndAt: "2026-11-01T07:30:00Z", startUtcOffsetSeconds: -14400,
        endUtcOffsetSeconds: -18000
      })], idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ status: "published" });
  });

  it("exposes only the newest published schedule while retaining superseded version history", async () => {
    const setup = await publishedFixture("version-supersession");
    if (setup.employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    const nextDraft = await draftWithTemplate(setup.target, setup.target.owner);
    const next = await publishScheduleVersion(pool, {
      sessionId: setup.target.owner.sessionId,
      scheduleVersionId: nextDraft.scheduleVersionId,
      expectedScheduleVersion: nextDraft.scheduleVersion,
      assignments: [ordinaryAssignment(
        setup.employee.employeeLocationId,
        nextDraft.shiftTemplateId,
        {
          localStartAt: "2026-09-14T07:00:00", localEndAt: "2026-09-14T19:00:00",
          resolvedStartAt: "2026-09-14T11:00:00Z", resolvedEndAt: "2026-09-14T23:00:00Z",
          responsibilities: ["new_version"], overlapApproved: false
        }
      )],
      idempotencyKey: randomUUID()
    });
    const current = await listDatedShiftAssignments(pool, {
      sessionId: setup.target.owner.sessionId, locationId: setup.target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-14"
    });
    expect(current).toHaveLength(1);
    expect(current?.[0]).toMatchObject({
      assignmentId: next.assignmentIds[0], scheduleVersionId: nextDraft.scheduleVersionId
    });
    expect(await listOwnPublishedShiftAssignments(pool, {
      sessionId: setup.employee.sessionId,
      fromDate: "2026-09-14", throughDate: "2026-09-14"
    })).toHaveLength(1);
    expect(await listDatedShiftAssignments(pool, {
      sessionId: setup.target.owner.sessionId, locationId: setup.target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-14", includeHistory: true
    })).toHaveLength(2);
    expect(await inspectScheduleOverlaps(pool, {
      sessionId: setup.target.owner.sessionId, locationId: setup.target.locationA,
      employeeLocationId: setup.employee.employeeLocationId,
      startsAt: "2026-09-14T12:00:00Z", endsAt: "2026-09-14T13:00:00Z"
    })).toMatchObject({ assignments: [{ assignmentId: next.assignmentIds[0] }] });
    expect(await getScheduleVersionState(pool, {
      sessionId: setup.target.owner.sessionId,
      scheduleVersionId: setup.scheduleVersionId
    })).toMatchObject({
      status: "superseded", supersededByScheduleVersionId: nextDraft.scheduleVersionId
    });
    expect((await inspector.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM bm.schedule_versions
       WHERE tenant_id = $1 AND location_id = $2 AND status = 'published'`,
      [setup.target.tenantId, setup.target.locationA]
    )).rows[0]?.count).toBe(1);
  });

  it("keeps published assignments immutable when a template changes or override replaces one date", async () => {
    const setup = await publishedFixture("history");
    const nextDraft = await draftWithTemplate(setup.target, setup.target.owner);
    await putShiftTemplate(pool, {
      sessionId: setup.target.owner.sessionId,
      scheduleVersionId: nextDraft.scheduleVersionId,
      expectedScheduleVersion: nextDraft.scheduleVersion,
      shiftTemplateId: nextDraft.shiftTemplateId, expectedTemplateVersion: 1,
      label: "Changed future template", roleLabel: "Closer", localStartTime: "07:00",
      localEndTime: "19:00", endDayOffset: 0, recurrenceDays: [1],
      recurrenceStartDate: "2026-09-14", recurrenceEndDate: "2026-09-14",
      responsibilities: ["future_only"], idempotencyKey: randomUUID()
    });
    const override = await applyScheduleOverride(pool, {
      sessionId: setup.target.owner.sessionId,
      targetAssignmentId: setup.assignmentId, expectedTargetVersion: 1,
      expectedScheduleVersion: setup.scheduleVersion,
      replacement: {
        employeeLocationId: setup.employee.employeeLocationId ?? "",
        localStartAt: "2026-09-14T08:00:00", localEndAt: "2026-09-14T16:00:00",
        resolvedStartAt: "2026-09-14T12:00:00Z", resolvedEndAt: "2026-09-14T20:00:00Z",
        startUtcOffsetSeconds: -14400, endUtcOffsetSeconds: -14400,
        responsibilities: ["override_only"], overlapApproved: false
      },
      reason: "Single synthetic date exception", idempotencyKey: randomUUID()
    });
    const history = await listDatedShiftAssignments(pool, {
      sessionId: setup.target.owner.sessionId, locationId: setup.target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-14", includeHistory: true
    });
    expect(history).toHaveLength(2);
    expect(history?.find((row) => row.assignmentId === setup.assignmentId)).toMatchObject({
      state: "superseded", localStartAt: "2026-09-14T06:00:00",
      supersededByAssignmentId: override.resultingAssignmentId
    });
    expect(history?.find((row) => row.assignmentId === override.resultingAssignmentId)).toMatchObject({
      state: "published", supersedesAssignmentId: setup.assignmentId,
      responsibilities: ["override_only"]
    });
  });

  it("rejects stale concurrent publication and leaves one audit/outbox publication", async () => {
    const target = await fixture("stale-publish");
    const employee = await actor(target, "employee", "stale-employee", target.locationA);
    if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    const draft = await draftWithTemplate(target, target.owner);
    const command = {
      sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.scheduleVersion,
      assignments: [ordinaryAssignment(employee.employeeLocationId, draft.shiftTemplateId)]
    };
    const keys = [randomUUID(), randomUUID()] as const;
    const settled = await Promise.allSettled([
      publishScheduleVersion(pool, { ...command, idempotencyKey: keys[0] }),
      publishScheduleVersion(pool, { ...command, idempotencyKey: keys[1] })
    ]);
    expect(settled.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(settled.filter((item) => item.status === "rejected")).toHaveLength(1);
    const winner = settled.findIndex((item) => item.status === "fulfilled");
    const firstResult = settled[winner];
    if (winner < 0 || firstResult?.status !== "fulfilled") throw new Error("No winning publication.");
    await expect(publishScheduleVersion(pool, {
      ...command, idempotencyKey: keys[winner] ?? ""
    })).resolves.toEqual(firstResult.value);
    const evidence = await inspector.query<{ assignments: number; audits: number; events: number }>(
      `SELECT
         (SELECT count(*)::int FROM bm.shift_assignments WHERE schedule_version_id = $1) AS assignments,
         (SELECT count(*)::int FROM bm.audit_events WHERE record_id = $1 AND action = 'schedule.version.published') AS audits,
         (SELECT count(*)::int FROM bm.outbox_events WHERE aggregate_id = $1 AND event_type = 'schedule.published.v1') AS events`,
      [draft.scheduleVersionId]
    );
    expect(evidence.rows[0]).toEqual({ assignments: 1, audits: 1, events: 1 });
  });

  it("serializes distinct drafts at one location with one BM409 loser and no partial effects", async () => {
    const target = await fixture("distinct-draft-race");
    const employee = await actor(target, "employee", "distinct-draft-employee", target.locationA);
    if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    const draftA = await draftWithTemplate(target, target.owner);
    const draftB = await draftWithTemplate(target, target.owner);
    const commands = [draftA, draftB].map((draft, index) => ({
      sessionId: target.owner.sessionId,
      scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.scheduleVersion,
      assignments: [ordinaryAssignment(employee.employeeLocationId, draft.shiftTemplateId, {
        localDate: `2026-09-${14 + index}`,
        localStartAt: `2026-09-${14 + index}T06:00:00`,
        localEndAt: `2026-09-${14 + index}T18:00:00`,
        resolvedStartAt: `2026-09-${14 + index}T10:00:00Z`,
        resolvedEndAt: `2026-09-${14 + index}T22:00:00Z`
      })],
      idempotencyKey: randomUUID()
    }));
    const settled = await Promise.allSettled(commands.map((command) => publishScheduleVersion(pool, command)));
    const winnerIndex = settled.findIndex((item) => item.status === "fulfilled");
    const loserIndex = settled.findIndex((item) => item.status === "rejected");
    expect(winnerIndex).toBeGreaterThanOrEqual(0);
    expect(loserIndex).toBeGreaterThanOrEqual(0);
    expect(settled.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(settled.filter((item) => item.status === "rejected")).toHaveLength(1);
    const loser = settled[loserIndex];
    if (loser?.status !== "rejected") throw new Error("Distinct-draft race had no loser.");
    expect(loser.reason).toMatchObject({ code: "BM409" });

    const scheduleRows = await inspector.query<{
      id: string; status: string; assignments: number; audits: number; events: number; idempotency: number;
    }>(
      `SELECT version_row.id, version_row.status,
         (SELECT count(*)::int FROM bm.shift_assignments
           WHERE schedule_version_id = version_row.id) AS assignments,
         (SELECT count(*)::int FROM bm.audit_events
           WHERE record_id = version_row.id AND action = 'schedule.version.published') AS audits,
         (SELECT count(*)::int FROM bm.outbox_events
           WHERE aggregate_id = version_row.id AND event_type = 'schedule.published.v1') AS events,
         (SELECT count(*)::int FROM bm.idempotency_records
           WHERE tenant_id = version_row.tenant_id
             AND operation = 'schedule.version.publish'
             AND idempotency_key = $3) AS idempotency
       FROM bm.schedule_versions AS version_row
       WHERE version_row.tenant_id = $1 AND version_row.id = ANY($2::uuid[])
       ORDER BY version_row.id`,
      [target.tenantId, [draftA.scheduleVersionId, draftB.scheduleVersionId],
        commands[loserIndex]?.idempotencyKey]
    );
    const winnerId = commands[winnerIndex]?.scheduleVersionId;
    const loserId = commands[loserIndex]?.scheduleVersionId;
    expect(scheduleRows.rows.find((row) => row.id === winnerId)).toMatchObject({
      status: "published", assignments: 1, audits: 1, events: 1
    });
    expect(scheduleRows.rows.find((row) => row.id === loserId)).toEqual({
      id: loserId, status: "draft", assignments: 0, audits: 0, events: 0, idempotency: 0
    });
    expect((await inspector.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM bm.schedule_versions
       WHERE tenant_id = $1 AND location_id = $2 AND status = 'published'`,
      [target.tenantId, target.locationA]
    )).rows[0]?.count).toBe(1);
  });

  it("allows concurrent publication at different locations", async () => {
    const target = await fixture("cross-location-race");
    const employeeA = await actor(target, "employee", "cross-location-employee-a", target.locationA);
    const employeeB = await actor(target, "employee", "cross-location-employee-b", target.locationB);
    if (employeeA.employeeLocationId === undefined || employeeB.employeeLocationId === undefined) {
      throw new Error("Employee locations missing.");
    }
    const draftA = await draftWithTemplate(target, target.owner, target.locationA);
    const draftB = await draftWithTemplate(target, target.owner, target.locationB);
    const settled = await Promise.allSettled([
      publishScheduleVersion(pool, {
        sessionId: target.owner.sessionId, scheduleVersionId: draftA.scheduleVersionId,
        expectedScheduleVersion: draftA.scheduleVersion,
        assignments: [ordinaryAssignment(employeeA.employeeLocationId, draftA.shiftTemplateId)],
        idempotencyKey: randomUUID()
      }),
      publishScheduleVersion(pool, {
        sessionId: target.owner.sessionId, scheduleVersionId: draftB.scheduleVersionId,
        expectedScheduleVersion: draftB.scheduleVersion,
        assignments: [ordinaryAssignment(employeeB.employeeLocationId, draftB.shiftTemplateId)],
        idempotencyKey: randomUUID()
      })
    ]);
    expect(settled.every((item) => item.status === "fulfilled")).toBe(true);
    expect((await inspector.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM bm.schedule_versions
       WHERE tenant_id = $1 AND status = 'published'`,
      [target.tenantId]
    )).rows[0]?.count).toBe(2);
  });
});

describe("MG-03 overlap, coverage, revocation, and ACLs", () => {
  it("rejects manager coverage actions above the delegable ceiling atomically", async () => {
    const target = await fixture("manager-coverage-ceiling");
    const manager = await actor(target, "manager", "coverage-manager", target.locationA);
    const employee = await actor(target, "employee", "coverage-employee", target.locationA);
    if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    await grantSchedules(target, manager.membershipId, target.locationA, ["approve"], true);
    const deniedKey = randomUUID();
    const before = await coverageEvidence(target);
    await expect(createTemporaryCoverageGrant(pool, {
      sessionId: manager.sessionId, locationId: target.locationA,
      employeeLocationId: employee.employeeLocationId,
      startsAt: "2026-09-14T10:00:00Z", endsAt: "2026-09-14T11:00:00Z",
      allowedActions: ["export"], responsibilities: ["export_is_only_a_label"],
      overlapApproved: false, idempotencyKey: deniedKey
    })).rejects.toMatchObject({ code: "42501" });
    await expect(createTemporaryCoverageGrant(pool, {
      sessionId: manager.sessionId, locationId: target.locationA,
      employeeLocationId: employee.employeeLocationId,
      startsAt: "2026-09-14T11:00:00Z", endsAt: "2026-09-14T12:00:00Z",
      allowedActions: ["approve", "export"], responsibilities: [],
      overlapApproved: false, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    expect(await coverageEvidence(target)).toEqual(before);

    await grantSchedules(target, manager.membershipId, target.locationA, ["export"], true);
    const authorizedBefore = await coverageEvidence(target);
    await expect(createTemporaryCoverageGrant(pool, {
      sessionId: manager.sessionId, locationId: target.locationA,
      employeeLocationId: employee.employeeLocationId,
      startsAt: "2026-09-14T10:00:00Z", endsAt: "2026-09-14T11:00:00Z",
      allowedActions: ["export"], responsibilities: ["export_is_only_a_label"],
      overlapApproved: false, idempotencyKey: deniedKey
    })).resolves.toMatchObject({
      status: "active", responsibilityAuthority: "descriptive_labels_only"
    });
    expect(await coverageEvidence(target)).toEqual({
      grants: authorizedBefore.grants + 1, audits: authorizedBefore.audits + 1,
      events: authorizedBefore.events + 1, idempotency: authorizedBefore.idempotency + 1
    });
  });

  it("denies manager coverage at the wrong location, without assignment, or after delegation revocation", async () => {
    const target = await fixture("manager-coverage-context");
    const employeeA = await actor(target, "employee", "coverage-context-employee-a", target.locationA);
    const employeeB = await actor(target, "employee", "coverage-context-employee-b", target.locationB);
    const wrongLocation = await actor(target, "manager", "coverage-wrong-location", target.locationA);
    const unassigned = await actor(target, "manager", "coverage-unassigned");
    const revoked = await actor(target, "manager", "coverage-revoked", target.locationA);
    if (employeeA.employeeLocationId === undefined || employeeB.employeeLocationId === undefined) {
      throw new Error("Employee locations missing.");
    }
    await grantSchedules(target, wrongLocation.membershipId, target.locationA, ["approve", "view"], true);
    await grantSchedules(target, unassigned.membershipId, target.locationA, ["approve", "view"], true);
    const revokedGrantId = await grantSchedules(
      target, revoked.membershipId, target.locationA, ["approve", "view"], true
    );
    await revokePermission(pool, {
      tenantId: target.tenantId, actorUserId: target.owner.userId,
      grantId: revokedGrantId, expectedVersion: 1, idempotencyKey: randomUUID()
    });
    const before = await coverageEvidence(target);
    const attempts = [
      { sessionId: wrongLocation.sessionId, locationId: target.locationB,
        employeeLocationId: employeeB.employeeLocationId },
      { sessionId: unassigned.sessionId, locationId: target.locationA,
        employeeLocationId: employeeA.employeeLocationId },
      { sessionId: revoked.sessionId, locationId: target.locationA,
        employeeLocationId: employeeA.employeeLocationId }
    ];
    for (const attempt of attempts) {
      await expect(createTemporaryCoverageGrant(pool, {
        ...attempt, startsAt: "2026-09-15T10:00:00Z", endsAt: "2026-09-15T11:00:00Z",
        allowedActions: ["view"], responsibilities: [], overlapApproved: false,
        idempotencyKey: randomUUID()
      })).rejects.toMatchObject({ code: "42501" });
    }
    expect(await coverageEvidence(target)).toEqual(before);
  });

  it("keeps FULL support coverage inside exact owner-approved scope and denies READ_ONLY, revoked, and expired support", async () => {
    const target = await fixture("support-coverage-ceiling");
    const employeeA = await actor(target, "employee", "support-coverage-employee-a", target.locationA);
    const employeeB = await actor(target, "employee", "support-coverage-employee-b", target.locationB);
    if (employeeA.employeeLocationId === undefined || employeeB.employeeLocationId === undefined) {
      throw new Error("Employee locations missing.");
    }
    const administratorUserId = await identity("support-coverage-admin");
    await pool.query(
      "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorUserId]
    );
    const startsAt = new Date(Date.now() - 60_000);
    const endsAt = new Date(Date.now() + 3_600_000);
    const approveGrant = async (
      mode: "READ_ONLY" | "FULL",
      actions: readonly ("view" | "approve" | "export")[],
      window: { readonly startsAt?: Date; readonly endsAt?: Date } = {}
    ): Promise<{ grantId: string; sessionId: string }> => {
      const grantId = await requestSupportGrant(pool, {
        tenantId: target.tenantId, administratorUserId, mode,
        locations: [target.locationA], features: ["schedules"], actions,
        fields: ["schedule"], startsAt: window.startsAt ?? startsAt,
        endsAt: window.endsAt ?? endsAt, idempotencyKey: randomUUID()
      });
      await approveSupportGrant(pool, {
        tenantId: target.tenantId, grantId, ownerUserId: target.owner.userId,
        authMethod: "passkey", expectedVersion: 1, idempotencyKey: randomUUID()
      });
      return { grantId, sessionId: await session(administratorUserId, target.tenantId, grantId) };
    };
    const input = {
      locationId: target.locationA, employeeLocationId: employeeA.employeeLocationId,
      startsAt: "2026-09-16T10:00:00Z", endsAt: "2026-09-16T11:00:00Z",
      allowedActions: ["export"] as const, responsibilities: [] as const,
      overlapApproved: false
    };

    const readOnly = await approveGrant("READ_ONLY", ["view", "export"]);
    await expect(createTemporaryCoverageGrant(pool, {
      sessionId: readOnly.sessionId, supportGrantId: readOnly.grantId,
      ...input, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });

    const approveOnly = await approveGrant("FULL", ["approve"]);
    const before = await coverageEvidence(target);
    await expect(createTemporaryCoverageGrant(pool, {
      sessionId: approveOnly.sessionId, supportGrantId: approveOnly.grantId,
      ...input, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    expect(await coverageEvidence(target)).toEqual(before);

    const scoped = await approveGrant("FULL", ["approve", "export"]);
    await expect(createTemporaryCoverageGrant(pool, {
      sessionId: scoped.sessionId, supportGrantId: scoped.grantId,
      ...input, idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ status: "active" });
    await expect(createTemporaryCoverageGrant(pool, {
      sessionId: scoped.sessionId, supportGrantId: scoped.grantId,
      ...input, locationId: target.locationB, employeeLocationId: employeeB.employeeLocationId,
      startsAt: "2026-09-16T12:00:00Z", endsAt: "2026-09-16T13:00:00Z",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await revokeSupportGrant(pool, {
      tenantId: target.tenantId, grantId: scoped.grantId,
      ownerUserId: target.owner.userId, expectedVersion: 2, idempotencyKey: randomUUID()
    });
    await expect(createTemporaryCoverageGrant(pool, {
      sessionId: scoped.sessionId, supportGrantId: scoped.grantId,
      ...input, startsAt: "2026-09-16T14:00:00Z", endsAt: "2026-09-16T15:00:00Z",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });

    const expired = await approveGrant("FULL", ["approve", "export"], {
      startsAt: new Date(Date.now() - 120_000),
      endsAt: new Date(Date.now() - 60_000)
    });
    await expect(createTemporaryCoverageGrant(pool, {
      sessionId: expired.sessionId, supportGrantId: expired.grantId,
      ...input, startsAt: "2026-09-16T16:00:00Z", endsAt: "2026-09-16T17:00:00Z",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
  });

  it("keeps collisions separate and requires explicit overlap approval", async () => {
    const setup = await publishedFixture("overlap");
    if (setup.employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    await expect(createTemporaryCoverageGrant(pool, {
      sessionId: setup.target.owner.sessionId, locationId: setup.target.locationA,
      employeeLocationId: setup.employee.employeeLocationId,
      startsAt: "2026-09-14T11:00:00Z", endsAt: "2026-09-14T13:00:00Z",
      allowedActions: ["view"], responsibilities: ["coverage"],
      overlapApproved: false, reason: "Synthetic overlap", idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM409" });
    const grant = await createTemporaryCoverageGrant(pool, {
      sessionId: setup.target.owner.sessionId, locationId: setup.target.locationA,
      employeeLocationId: setup.employee.employeeLocationId,
      startsAt: "2026-09-14T11:00:00Z", endsAt: "2026-09-14T13:00:00Z",
      allowedActions: ["view"], responsibilities: ["coverage"],
      overlapApproved: true, reason: "Explicit synthetic approval", idempotencyKey: randomUUID()
    });
    const overlaps = await inspectScheduleOverlaps(pool, {
      sessionId: setup.target.owner.sessionId, locationId: setup.target.locationA,
      employeeLocationId: setup.employee.employeeLocationId,
      startsAt: "2026-09-14T11:30:00Z", endsAt: "2026-09-14T12:30:00Z"
    });
    expect(overlaps).toMatchObject({
      authorityRule: "separate_records_no_implicit_union",
      responsibilityAuthority: "descriptive_labels_only"
    });
    expect(overlaps?.assignments).toHaveLength(1);
    expect(overlaps?.temporaryCoverageGrants).toHaveLength(1);
    await expect(revokeTemporaryCoverageGrant(pool, {
      sessionId: setup.target.owner.sessionId,
      temporaryCoverageGrantId: grant.temporaryCoverageGrantId,
      expectedVersion: grant.version, reason: "Coverage ended", idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ status: "revoked", version: 2 });
  });

  it("forbids self-grant and denies own schedule after membership revocation while retaining admin history", async () => {
    const target = await fixture("revoked-membership");
    const manager = await actor(target, "manager", "self-manager", target.locationA);
    if (manager.employeeLocationId === undefined) throw new Error("Manager location missing.");
    await grantSchedules(target, manager.membershipId, target.locationA, ["approve", "view"], true);
    await expect(createTemporaryCoverageGrant(pool, {
      sessionId: manager.sessionId, locationId: target.locationA,
      employeeLocationId: manager.employeeLocationId,
      startsAt: "2026-09-14T10:00:00Z", endsAt: "2026-09-14T11:00:00Z",
      allowedActions: ["view"], responsibilities: [], overlapApproved: false,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });

    const partner = await actor(target, "partner", "self-partner", target.locationA);
    if (partner.employeeLocationId === undefined) throw new Error("Partner location missing.");
    await grantSchedules(target, partner.membershipId, target.locationA, ["approve", "view"], true);
    await expect(createTemporaryCoverageGrant(pool, {
      sessionId: partner.sessionId, locationId: target.locationA,
      employeeLocationId: partner.employeeLocationId,
      startsAt: "2026-09-14T12:00:00Z", endsAt: "2026-09-14T13:00:00Z",
      allowedActions: ["view"], responsibilities: [], overlapApproved: false,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });

    const setup = await publishedFixture("revoked-history");
    expect(await listOwnPublishedShiftAssignments(pool, {
      sessionId: setup.employee.sessionId,
      fromDate: "2026-09-14", throughDate: "2026-09-14"
    })).toHaveLength(1);
    await changeMembership(pool, {
      tenantId: setup.target.tenantId, actorUserId: setup.target.owner.userId,
      membershipId: setup.employee.membershipId, role: "employee", status: "revoked",
      expectedVersion: 1, idempotencyKey: randomUUID()
    });
    expect(await listOwnPublishedShiftAssignments(pool, {
      sessionId: setup.employee.sessionId,
      fromDate: "2026-09-14", throughDate: "2026-09-14"
    })).toBeNull();
    expect(await listDatedShiftAssignments(pool, {
      sessionId: setup.target.owner.sessionId, locationId: setup.target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-14", includeHistory: true
    })).toHaveLength(1);
  });

  it("revokes assignments without deleting publication history and couples audit/outbox", async () => {
    const setup = await publishedFixture("assignment-revoke");
    const revoked = await revokeShiftAssignment(pool, {
      sessionId: setup.target.owner.sessionId, assignmentId: setup.assignmentId,
      expectedAssignmentVersion: 1, expectedScheduleVersion: setup.scheduleVersion,
      reason: "Synthetic cancellation", idempotencyKey: randomUUID()
    });
    expect(revoked).toMatchObject({ state: "revoked", assignmentVersion: 2 });
    const row = await inspector.query<{ state: string; audits: number; events: number }>(
      `SELECT assignment.state,
         (SELECT count(*)::int FROM bm.audit_events WHERE record_id = assignment.id) AS audits,
         (SELECT count(*)::int FROM bm.outbox_events WHERE aggregate_id = assignment.schedule_version_id) AS events
       FROM bm.shift_assignments AS assignment WHERE assignment.id = $1`,
      [setup.assignmentId]
    );
    expect(row.rows[0]).toMatchObject({ state: "revoked", audits: 1, events: 2 });
  });

  it("exposes no direct schedule table mutation to bm_app or bm_worker", async () => {
    const scheduleTables = [
      "schedule_location_settings", "schedule_configuration_snapshots", "schedule_versions",
      "shift_templates", "shift_template_responsibilities", "shift_assignments",
      "shift_assignment_responsibilities", "schedule_overrides", "temporary_coverage_grants"
    ];
    const tables = await inspector.query<{
      relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean; public_has_access: boolean;
    }>(
      `SELECT class.relname, class.relrowsecurity, class.relforcerowsecurity,
         EXISTS (
           SELECT 1 FROM aclexplode(COALESCE(class.relacl, acldefault('r', class.relowner))) AS privilege
           WHERE privilege.grantee = 0
             AND privilege.privilege_type IN ('SELECT','INSERT','UPDATE','DELETE')
         ) AS public_has_access
       FROM pg_class AS class
       WHERE class.oid = ANY($1::regclass[]) ORDER BY class.relname`,
      [scheduleTables.map((table) => `bm.${table}`)]
    );
    expect(tables.rows).toHaveLength(9);
    expect(tables.rows.every((row) =>
      row.relrowsecurity && row.relforcerowsecurity && !row.public_has_access
    )).toBe(true);

    const privileges = await inspector.query<{
      role_name: string; table_name: string;
      can_select: boolean; can_insert: boolean; can_update: boolean; can_delete: boolean;
    }>(
      `SELECT role_name, table_name,
         has_table_privilege(role_name, 'bm.' || table_name, 'SELECT') AS can_select,
         has_table_privilege(role_name, 'bm.' || table_name, 'INSERT') AS can_insert,
         has_table_privilege(role_name, 'bm.' || table_name, 'UPDATE') AS can_update,
         has_table_privilege(role_name, 'bm.' || table_name, 'DELETE') AS can_delete
       FROM unnest(ARRAY['bm_app','bm_worker']) AS role_name
       CROSS JOIN unnest($1::text[]) AS table_name`,
      [scheduleTables]
    );
    expect(privileges.rows).toHaveLength(18);
    expect(privileges.rows.every((row) =>
      !row.can_select && !row.can_insert && !row.can_update && !row.can_delete
    )).toBe(true);

    const entryPoints = [
      "update_schedule_location_settings", "create_schedule_version", "put_shift_template",
      "publish_schedule_version", "apply_schedule_override", "revoke_shift_assignment",
      "create_temporary_coverage_grant", "revoke_temporary_coverage_grant",
      "get_schedule_version_state", "list_dated_shift_assignments",
      "list_own_published_shift_assignments", "inspect_schedule_overlaps"
    ];
    const functions = await inspector.query<{
      proname: string; prosecdef: boolean; proconfig: string[]; owner: string;
    }>(
      `SELECT procedure.proname, procedure.prosecdef, procedure.proconfig,
              owner.rolname AS owner
       FROM pg_proc AS procedure
       JOIN pg_namespace AS namespace ON namespace.oid = procedure.pronamespace
       JOIN pg_roles AS owner ON owner.oid = procedure.proowner
       WHERE namespace.nspname = 'bm' AND procedure.proname = ANY($1::text[])
       ORDER BY procedure.proname`,
      [entryPoints]
    );
    expect(functions.rows).toHaveLength(12);
    expect(functions.rows.every((row) => row.prosecdef &&
      row.proconfig.length === 1 && row.proconfig[0] === "search_path=pg_catalog" &&
      row.owner === "bm_queue_executor")).toBe(true);
  });
});
