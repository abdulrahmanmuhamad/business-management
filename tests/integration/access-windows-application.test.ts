import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createScheduleVersion,
  createTemporaryCoverageGrantForSubject,
  createTenantFoundation,
  delegatePermission,
  listTemporaryCoverageGrants,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  revokeTemporaryCoverageGrantForSubject,
  type PublishedAssignmentInput
} from "@bm/database";
import {
  evaluateWorkforceLiveAccess,
  evaluateWorkforceWorkCoverage,
  listWorkforcePersonalSchedulePage,
  listWorkforcePersonalCoveragePage,
  projectTemporaryCoverage,
  projectPersonalScheduleAssignment
} from "../../apps/web/lib/workforce-access.js";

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
  readonly locationId: string;
  readonly owner: Actor;
}

async function session(userId: string, tenantId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenantId]
  );
  return id;
}

async function fixture(label: string): Promise<Fixture> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  await createTenantFoundation(pool, {
    tenantId,
    tenantName: `Synthetic ${label} tenant`,
    legalEntityId,
    legalEntityName: `Synthetic ${label} entity`,
    locationId,
    locationName: `Synthetic ${label} location`,
    locationType: "gas_station",
    timezone: "UTC",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  const userId = await provisionIdentity(pool, {
    email: `${label}-owner-${randomUUID()}@example.test`,
    name: `Synthetic ${label} owner`,
    emailVerified: true
  });
  const membershipId = await provisionTenantPrimaryOwner(pool, tenantId, userId);
  return {
    tenantId,
    locationId,
    owner: { userId, membershipId, sessionId: await session(userId, tenantId) }
  };
}

async function employee(target: Fixture, label: string): Promise<Actor> {
  const userId = await provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`,
    name: `Synthetic ${label}`,
    emailVerified: true
  });
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role: "employee",
    idempotencyKey: randomUUID()
  });
  const employeeLocationId = await assignLocation(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    membershipId,
    locationId: target.locationId,
    role: "employee",
    activeFrom: "2020-01-01",
    idempotencyKey: randomUUID()
  });
  return {
    userId,
    membershipId,
    employeeLocationId,
    sessionId: await session(userId, target.tenantId)
  };
}

function withoutZone(instant: string): string {
  return instant.replace(/\.\d{3}Z$/u, "");
}

function addMinutes(instant: Date, minutes: number): string {
  return new Date(instant.getTime() + minutes * 60_000).toISOString();
}

function nextWholeMinute(): Date {
  return new Date(Math.ceil(Date.now() / 60_000) * 60_000);
}

async function publish(
  target: Fixture,
  input: PublishedAssignmentInput
): Promise<{ readonly assignmentId: string; readonly start: string; readonly end: string }> {
  const draft = await createScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    locationId: target.locationId,
    label: "BM-010 Workforce application integration",
    idempotencyKey: randomUUID()
  });
  const result = await publishScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    scheduleVersionId: draft.scheduleVersionId,
    expectedScheduleVersion: draft.version,
    assignments: [input],
    idempotencyKey: randomUUID()
  });
  const assignmentId = result.assignmentIds[0];
  if (assignmentId === undefined) throw new Error("Published assignment missing.");
  return { assignmentId, start: input.resolvedStartAt, end: input.resolvedEndAt };
}

beforeAll(async () => {
  expect((await inspector.query<{ server_version: string }>("SHOW server_version"))
    .rows[0]?.server_version).toContain("18.6");
});

afterAll(async () => {
  await Promise.all([pool.end(), inspector.end()]);
});

describe("BM-010 Workforce application adapters on real PostgreSQL", () => {
  it("keeps grace-based live access separate from full-containment work authority", async () => {
    const target = await fixture("adapter-grace");
    const worker = await employee(target, "adapter-grace-worker");
    if (worker.employeeLocationId === undefined) throw new Error("Employee location missing.");
    await delegatePermission(pool, {
      tenantId: target.tenantId,
      actorUserId: target.owner.userId,
      subjectMembershipId: worker.membershipId,
      grant: {
        locationId: target.locationId,
        feature: "schedules",
        actions: ["view", "create"],
        fields: ["amount", "time_log"],
        canDelegate: false
      },
      idempotencyKey: randomUUID()
    });
    const now = nextWholeMinute();
    const start = addMinutes(now, 10);
    const end = addMinutes(now, 70);
    await publish(target, {
      employeeLocationId: worker.employeeLocationId,
      localDate: start.slice(0, 10),
      localStartAt: withoutZone(start),
      localEndAt: withoutZone(end),
      resolvedStartAt: start,
      resolvedEndAt: end,
      startUtcOffsetSeconds: 0,
      endUtcOffsetSeconds: 0,
      responsibilities: ["operations"],
      overlapApproved: false
    });

    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "create", fields: ["amount"] }
    })).resolves.toMatchObject({ allowed: true, authority: "published_assignment" });
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "settings", fields: ["amount"] }
    })).resolves.toMatchObject({ allowed: false });
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "create", fields: ["payroll_amount"] }
    })).resolves.toMatchObject({ allowed: false });

    await expect(evaluateWorkforceWorkCoverage(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      workStartAt: addMinutes(now, 1),
      workEndAt: addMinutes(now, 5),
      policy: { action: "create", fields: ["time_log"] }
    })).resolves.toMatchObject({ covered: false });
    await expect(evaluateWorkforceWorkCoverage(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      workStartAt: addMinutes(now, 20),
      workEndAt: addMinutes(now, 30),
      policy: { action: "create", fields: ["time_log"] }
    })).resolves.toMatchObject({ covered: true, authority: "published_assignment" });
  });

  it("preserves self-only schedule history after relationship expiry without live/work authority", async () => {
    const target = await fixture("adapter-history");
    const worker = await employee(target, "adapter-history-worker");
    const coworker = await employee(target, "adapter-history-coworker");
    if (worker.employeeLocationId === undefined || coworker.employeeLocationId === undefined) {
      throw new Error("Employee locations missing.");
    }
    const now = nextWholeMinute();
    const start = addMinutes(now, 10);
    const end = addMinutes(now, 70);
    const own = await publish(target, {
      employeeLocationId: worker.employeeLocationId,
      localDate: start.slice(0, 10),
      localStartAt: withoutZone(start),
      localEndAt: withoutZone(end),
      resolvedStartAt: start,
      resolvedEndAt: end,
      startUtcOffsetSeconds: 0,
      endUtcOffsetSeconds: 0,
      responsibilities: [],
      overlapApproved: false
    });
    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET status='inactive',version=version+1,updated_at=transaction_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, worker.employeeLocationId]
    );

    const page = await listWorkforcePersonalSchedulePage(pool, {
      sessionId: worker.sessionId,
      limit: 100
    });
    expect(page?.items.some((item) => item.assignmentId === own.assignmentId)).toBe(true);
    expect(page?.items.every((item) => item.subjectMembershipId === worker.membershipId)).toBe(true);
    expect(page?.items.some((item) => item.subjectMembershipId === coworker.membershipId)).toBe(false);
    expect(page?.items.map(projectPersonalScheduleAssignment)[0]).not.toHaveProperty("employeeLocationId");
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "view", fields: [] }
    })).resolves.toMatchObject({ allowed: false });
    await expect(evaluateWorkforceWorkCoverage(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      workStartAt: addMinutes(now, 20),
      workEndAt: addMinutes(now, 30),
      policy: { action: "create", fields: ["time_log"] }
    })).resolves.toMatchObject({ covered: false });
  });

  it("applies temporary coverage scope and revocation on the next live decision", async () => {
    const target = await fixture("adapter-coverage");
    const worker = await employee(target, "adapter-coverage-worker");
    const coworker = await employee(target, "adapter-coverage-coworker");
    const now = new Date();
    const grant = await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      subjectMembershipId: worker.membershipId,
      startsAt: addMinutes(now, -5),
      endsAt: addMinutes(now, 30),
      actions: ["view"],
      fields: ["notes"],
      idempotencyKey: randomUUID()
    });
    const management = await listTemporaryCoverageGrants(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      status: "active",
      limit: 10
    });
    expect(management?.items).toHaveLength(1);
    expect(management?.items[0]).toMatchObject({
      temporaryCoverageGrantId: grant.temporaryCoverageGrantId,
      subjectMembershipId: worker.membershipId,
      employeeLabel: "Synthetic adapter-coverage-worker",
      locationId: target.locationId,
      status: "active",
      canRevoke: true,
      responsibilityAuthority: "descriptive_labels_only"
    });
    expect(await listTemporaryCoverageGrants(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      status: "all",
      limit: 10
    })).toBeNull();
    const planClient = await inspector.connect();
    try {
      await planClient.query("SET enable_seqscan=off");
      const firstPlan = await planClient.query(
        `EXPLAIN (FORMAT JSON) SELECT coverage.id
           FROM bm.temporary_coverage_grants AS coverage
          WHERE coverage.tenant_id=$1 AND coverage.location_id=$2
          ORDER BY coverage.id LIMIT 10`,
        [target.tenantId, target.locationId]
      );
      const laterPlan = await planClient.query(
        `EXPLAIN (FORMAT JSON) SELECT coverage.id
           FROM bm.temporary_coverage_grants AS coverage
          WHERE coverage.tenant_id=$1 AND coverage.location_id=$2 AND coverage.id>$3
          ORDER BY coverage.id LIMIT 10`,
        [target.tenantId, target.locationId, grant.temporaryCoverageGrantId]
      );
      expect(JSON.stringify(firstPlan.rows)).toContain("temporary_coverage_location_list_idx");
      expect(JSON.stringify(laterPlan.rows)).toContain("temporary_coverage_location_list_idx");
    } finally {
      planClient.release();
    }
    const personal = await listWorkforcePersonalCoveragePage(pool, {
      sessionId: worker.sessionId, limit: 10
    });
    expect(personal?.items.map(projectTemporaryCoverage)).toEqual([
      expect.objectContaining({
        id: grant.temporaryCoverageGrantId,
        subject_membership_id: worker.membershipId,
        location_id: target.locationId,
        status: "active",
        scope_semantics: "separate_record_no_implicit_union"
      })
    ]);
    expect(await listWorkforcePersonalCoveragePage(pool, {
      sessionId: coworker.sessionId, limit: 10
    })).toMatchObject({ items: [] });
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "view", fields: ["notes"] }
    })).resolves.toMatchObject({
      allowed: true,
      authority: "temporary_coverage",
      authorityId: grant.temporaryCoverageGrantId
    });
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "create", fields: ["notes"] }
    })).resolves.toMatchObject({ allowed: false });
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "view", fields: ["amount"] }
    })).resolves.toMatchObject({ allowed: false });

    await revokeTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      temporaryCoverageGrantId: grant.temporaryCoverageGrantId,
      expectedVersion: grant.version,
      reason: "Integration revocation",
      idempotencyKey: randomUUID()
    });
    expect(await listTemporaryCoverageGrants(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      status: "revoked",
      limit: 10
    })).toMatchObject({
      items: [expect.objectContaining({
        temporaryCoverageGrantId: grant.temporaryCoverageGrantId,
        version: 2,
        status: "revoked",
        canRevoke: false
      })]
    });
    expect(await listWorkforcePersonalCoveragePage(pool, {
      sessionId: worker.sessionId, limit: 10
    })).toMatchObject({
      items: [expect.objectContaining({
        temporaryCoverageGrantId: grant.temporaryCoverageGrantId,
        status: "revoked"
      })]
    });
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "view", fields: ["notes"] }
    })).resolves.toMatchObject({ allowed: false });
  });
});
