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
  requestSupportGrant,
  approveSupportGrant,
  revokeSupportGrant,
  revokeShiftAssignment,
  revokeTemporaryCoverageGrant,
  updateScheduleLocationSettings,
  withTenantTransaction,
  type PublishedAssignmentInput
} from "@bm/database";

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
  actions = ["view", "create", "edit", "cancel", "approve", "manage_settings"] as const
): Promise<void> {
  await delegatePermission(pool, {
    tenantId: target.tenantId, actorUserId: target.owner.userId,
    subjectMembershipId,
    grant: {
      locationId, feature: "schedules", actions, fields: ["*"], canDelegate: false
    },
    idempotencyKey: randomUUID()
  });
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
});

describe("MG-03 overlap, coverage, revocation, and ACLs", () => {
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
    expect(overlaps).toMatchObject({ authorityRule: "separate_records_no_implicit_union" });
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
    await grantSchedules(target, manager.membershipId, target.locationA);
    await expect(createTemporaryCoverageGrant(pool, {
      sessionId: manager.sessionId, locationId: target.locationA,
      employeeLocationId: manager.employeeLocationId,
      startsAt: "2026-09-14T10:00:00Z", endsAt: "2026-09-14T11:00:00Z",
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
    const privileges = await inspector.query<{
      app_insert: boolean; app_select: boolean; worker_insert: boolean; worker_select: boolean;
    }>(
      `SELECT
         has_table_privilege('bm_app','bm.shift_assignments','INSERT') AS app_insert,
         has_table_privilege('bm_app','bm.shift_assignments','SELECT') AS app_select,
         has_table_privilege('bm_worker','bm.shift_assignments','INSERT') AS worker_insert,
         has_table_privilege('bm_worker','bm.shift_assignments','SELECT') AS worker_select`
    );
    expect(privileges.rows[0]).toEqual({
      app_insert: false, app_select: false, worker_insert: false, worker_select: false
    });
  });
});
