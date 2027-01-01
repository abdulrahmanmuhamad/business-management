import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createScheduleVersion,
  createTemporaryCoverageGrant,
  createTemporaryCoverageGrantForSubject,
  createTenantFoundation,
  delegatePermission,
  evaluateLiveLocationAccess,
  evaluateWorkCoverage,
  listPersonalSchedulePage,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  revokeShiftAssignment,
  revokeTemporaryCoverageGrantForSubject,
  updateScheduleLocationSettings,
  withTenantTransaction,
  type LiveLocationAccessDecision,
  type PublishedAssignmentInput
} from "@bm/database";
import { approveSupportGrant, requestSupportGrant } from "../legacy-support-fixture.js";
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
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',
             statement_timestamp(),$4,$5)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenantId, supportGrantId ?? null]
  );
  return id;
}

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`,
    name: `Synthetic ${label}`,
    emailVerified: true
  });
}

async function fixture(
  label: string,
  timezone = "America/New_York"
): Promise<Fixture> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationA = randomUUID();
  const locationB = randomUUID();
  await createTenantFoundation(pool, {
    tenantId,
    legalEntityId,
    locationId: locationA,
    tenantName: `Synthetic ${label} tenant`,
    legalEntityName: `Synthetic ${label} entity`,
    locationName: `Synthetic ${label} A`,
    locationType: "gas_station",
    timezone,
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  await withTenantTransaction(pool, tenantId, (client) => client.query(
    `INSERT INTO bm.locations
       (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
        currency_precision,pnc_window_cutoff,business_day_cutoff)
       VALUES ($1,$2,$3,$4,'restaurant',$5,'USD',2,'22:00','04:00')`,
    [tenantId, locationB, legalEntityId, `Synthetic ${label} B`, timezone]
  ));
  const ownerUserId = await identity(`${label}-owner`);
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
  return {
    tenantId,
    legalEntityId,
    locationA,
    locationB,
    owner: {
      userId: ownerUserId,
      membershipId: ownerMembershipId,
      sessionId: await session(ownerUserId, tenantId)
    }
  };
}

async function actor(
  target: Fixture,
  role: "partner" | "manager" | "employee",
  label: string,
  locationId?: string,
  activeFrom = "2020-01-01",
  activeUntil?: string
): Promise<Actor> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role,
    idempotencyKey: randomUUID()
  });
  if (role === "partner") await restrictPartner(pool, { tenantId: target.tenantId, ownerUserId: target.owner.userId, membershipId });
  let employeeLocationId: string | undefined;
  if (locationId !== undefined) {
    employeeLocationId = await assignLocation(pool, {
      tenantId: target.tenantId,
      actorUserId: target.owner.userId,
      membershipId,
      locationId,
      role: role === "manager" ? "manager" : "employee",
      activeFrom,
      ...(activeUntil === undefined ? {} : { activeUntil }),
      idempotencyKey: randomUUID()
    });
  }
  return {
    userId,
    membershipId,
    sessionId: await session(userId, target.tenantId),
    ...(employeeLocationId === undefined ? {} : { employeeLocationId })
  };
}

async function grantSchedules(
  target: Fixture,
  subjectMembershipId: string,
  locationId: string,
  actions: readonly ("view" | "create" | "edit" | "cancel" | "approve" | "export" | "manage_settings")[],
  fields: readonly string[],
  canDelegate: boolean
): Promise<string> {
  return delegatePermission(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectMembershipId,
    grant: { locationId, feature: "schedules", actions, fields, canDelegate },
    idempotencyKey: randomUUID()
  });
}

async function grantLiveScope(
  target: Fixture,
  subjectMembershipId: string,
  actions: readonly ("view" | "create" | "edit" | "cancel" | "approve" | "export" | "manage_settings")[],
  fields: readonly string[]
): Promise<string> {
  return grantSchedules(target, subjectMembershipId, target.locationA, actions, fields, false);
}

function assignment(
  employeeLocationId: string,
  overrides: Partial<PublishedAssignmentInput> = {}
): PublishedAssignmentInput {
  return {
    employeeLocationId,
    localDate: "2026-09-17",
    localStartAt: "2026-09-17T06:00:00",
    localEndAt: "2026-09-17T18:00:00",
    resolvedStartAt: "2026-09-17T10:00:00Z",
    resolvedEndAt: "2026-09-17T22:00:00Z",
    startUtcOffsetSeconds: -14400,
    endUtcOffsetSeconds: -14400,
    responsibilities: ["operations"],
    overlapApproved: false,
    ...overrides
  };
}

async function publish(
  target: Fixture,
  assignments: readonly PublishedAssignmentInput[],
  label = "BM-010 synthetic schedule"
): Promise<{ readonly scheduleVersionId: string; readonly version: number; readonly assignmentIds: readonly string[] }> {
  const draft = await createScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    locationId: target.locationA,
    label,
    idempotencyKey: randomUUID()
  });
  const published = await publishScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    scheduleVersionId: draft.scheduleVersionId,
    expectedScheduleVersion: draft.version,
    assignments,
    idempotencyKey: randomUUID()
  });
  return {
    scheduleVersionId: published.scheduleVersionId,
    version: published.version,
    assignmentIds: published.assignmentIds
  };
}

async function evaluateAt(
  target: Fixture,
  subject: Actor,
  evaluatedAt: string,
  action = "create",
  fields: readonly string[] = ["amount"]
): Promise<LiveLocationAccessDecision> {
  const result = await inspector.query<{ result: LiveLocationAccessDecision }>(
    `SELECT bm.evaluate_live_subject_fact_at(
       $1,$2,$3,$4,$5::text[],$6::timestamptz
     ) AS result`,
    [target.tenantId, subject.membershipId, target.locationA, action, [...fields], evaluatedAt]
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("Live fact evaluator returned no row.");
  return row.result;
}

async function coverageCounts(target: Fixture): Promise<{
  readonly grants: number;
  readonly createAudits: number;
  readonly revokeAudits: number;
  readonly events: number;
}> {
  const result = await inspector.query<{
    grants: number;
    createAudits: number;
    revokeAudits: number;
    events: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM bm.temporary_coverage_grants WHERE tenant_id=$1) AS grants,
       (SELECT count(*)::int FROM bm.audit_events
         WHERE tenant_id=$1 AND action='schedule.coverage.created') AS "createAudits",
       (SELECT count(*)::int FROM bm.audit_events
         WHERE tenant_id=$1 AND action='schedule.coverage.revoked') AS "revokeAudits",
       (SELECT count(*)::int FROM bm.outbox_events
         WHERE tenant_id=$1 AND aggregate_type='access'
           AND aggregate_id IN (
             SELECT id FROM bm.temporary_coverage_grants WHERE tenant_id=$1
           )) AS events`,
    [target.tenantId]
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("Coverage count query returned no row.");
  return row;
}

beforeAll(async () => {
  expect((await inspector.query<{ server_version: string }>("SHOW server_version"))
    .rows[0]?.server_version).toContain("18.6");
});

afterAll(async () => {
  await Promise.all([pool.end(), inspector.end()]);
});

/** Coverage that must be running now, whatever the date: it ends a year from today (it was a fixed 1 Jan 2027). */
const openEnd = new Date(Date.now() + 365 * 86_400_000).toISOString();

describe("BM-010 Foundation live assignment authority", () => {
  it("enforces exact half-open default-grace boundaries from persisted assignment facts", async () => {
    const target = await fixture("live-boundaries");
    const employee = await actor(target, "employee", "live-boundaries-employee", target.locationA);
    if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    await grantLiveScope(target, employee.membershipId, ["create"], ["amount"]);
    const published = await publish(target, [assignment(employee.employeeLocationId)]);

    await expect(evaluateAt(target, employee, "2026-09-17T09:29:59.999Z"))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(target, employee, "2026-09-17T09:30:00.000Z"))
      .resolves.toMatchObject({ allowed: true, authority: "published_assignment", authorityId: published.assignmentIds[0] });
    await expect(evaluateAt(target, employee, "2026-09-17T22:59:59.999Z"))
      .resolves.toMatchObject({ allowed: true });
    await expect(evaluateAt(target, employee, "2026-09-17T23:00:00.000Z"))
      .resolves.toMatchObject({ allowed: false });
  });

  it("requires one current assignment permission grant for the complete action and field scope", async () => {
    const target = await fixture("live-assignment-scope");
    const employee = await actor(target, "employee", "live-assignment-scope-employee", target.locationA);
    if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    await grantLiveScope(target, employee.membershipId, ["view", "create"], ["amount"]);
    await publish(target, [assignment(employee.employeeLocationId)]);

    await expect(evaluateAt(target, employee, "2026-09-17T12:00:00Z", "create", ["amount"]))
      .resolves.toMatchObject({ allowed: true, authority: "published_assignment" });
    await expect(evaluateAt(target, employee, "2026-09-17T12:00:00Z", "settings", ["amount"]))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(target, employee, "2026-09-17T12:00:00Z", "create", ["payroll_amount"]))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(target, employee, "2026-09-17T12:00:00Z", "settings", ["payroll_amount"]))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(target, employee, "2026-09-17T12:00:00Z", "view", []))
      .resolves.toMatchObject({ allowed: true, authority: "published_assignment" });
  });

  it("uses non-default snapshotted grace and persisted DST-crossing instants", async () => {
    const target = await fixture("configured-grace-dst");
    const employee = await actor(target, "employee", "configured-grace-dst-employee", target.locationA);
    if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    await grantLiveScope(target, employee.membershipId, ["create"], ["amount"]);
    await updateScheduleLocationSettings(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      expectedVersion: 0,
      graceBeforeSeconds: 1020,
      graceAfterSeconds: 2580,
      idempotencyKey: randomUUID()
    });
    await publish(target, [assignment(employee.employeeLocationId, {
      localDate: "2026-03-08",
      localStartAt: "2026-03-08T01:30:00",
      localEndAt: "2026-03-08T04:30:00",
      resolvedStartAt: "2026-03-08T06:30:00Z",
      resolvedEndAt: "2026-03-08T08:30:00Z",
      startUtcOffsetSeconds: -18000,
      endUtcOffsetSeconds: -14400
    })]);

    await expect(evaluateAt(target, employee, "2026-03-08T06:12:59.999Z"))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(target, employee, "2026-03-08T06:13:00.000Z"))
      .resolves.toMatchObject({ allowed: true });
    await expect(evaluateAt(target, employee, "2026-03-08T09:12:59.999Z"))
      .resolves.toMatchObject({ allowed: true });
    await expect(evaluateAt(target, employee, "2026-03-08T09:13:00.000Z"))
      .resolves.toMatchObject({ allowed: false });
  });

  it("derives New York relationship dates from the evaluated instant and preserves session TimeZone", async () => {
    const target = await fixture("live-new-york-date");
    const valid = await actor(
      target, "employee", "live-new-york-date-valid", target.locationA,
      "2026-09-17", "2026-09-17"
    );
    const future = await actor(
      target, "employee", "live-new-york-date-future", target.locationA,
      "2026-09-17"
    );
    if (valid.employeeLocationId === undefined || future.employeeLocationId === undefined) {
      throw new Error("Employee locations missing.");
    }
    await grantLiveScope(target, valid.membershipId, ["create"], ["amount"]);
    await grantLiveScope(target, future.membershipId, ["create"], ["amount"]);
    const overnight = {
      localDate: "2026-09-17",
      localStartAt: "2026-09-17T20:00:00",
      localEndAt: "2026-09-18T01:00:00",
      resolvedStartAt: "2026-09-18T00:00:00Z",
      resolvedEndAt: "2026-09-18T05:00:00Z",
      startUtcOffsetSeconds: -14400,
      endUtcOffsetSeconds: -14400
    } as const;
    await publish(target, [
      assignment(valid.employeeLocationId, overnight),
      assignment(future.employeeLocationId, overnight)
    ]);
    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET active_from='2026-09-18',version=version+1,updated_at=transaction_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, future.employeeLocationId]
    );

    await expect(evaluateAt(target, valid, "2026-09-18T02:00:00Z"))
      .resolves.toMatchObject({ allowed: true });
    await expect(evaluateAt(target, future, "2026-09-18T02:00:00Z"))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(target, valid, "2026-09-18T03:59:59.999Z"))
      .resolves.toMatchObject({ allowed: true });
    await expect(evaluateAt(target, valid, "2026-09-18T04:00:00.000Z"))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: valid.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-18T03:00:00Z",
      workEndAt: "2026-09-18T03:30:00Z",
      action: "create",
      fields: ["amount"]
    })).resolves.toMatchObject({ covered: true });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: valid.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-18T03:30:00Z",
      workEndAt: "2026-09-18T04:30:00Z",
      action: "create",
      fields: ["amount"]
    })).resolves.toMatchObject({ covered: false });

    const client = await inspector.connect();
    try {
      await client.query("SET TIME ZONE 'Asia/Tokyo'");
      const before = (await client.query<{ TimeZone: string }>("SHOW TimeZone")).rows[0]?.TimeZone;
      const decision = await client.query<{ result: LiveLocationAccessDecision }>(
        "SELECT bm.evaluate_live_subject_fact_at($1,$2,$3,'create',ARRAY['amount']::text[],$4::timestamptz) AS result",
        [target.tenantId, valid.membershipId, target.locationA, "2026-09-18T02:00:00Z"]
      );
      const after = (await client.query<{ TimeZone: string }>("SHOW TimeZone")).rows[0]?.TimeZone;
      expect(decision.rows[0]?.result).toMatchObject({ allowed: true });
      expect({ before, after }).toEqual({ before: "Asia/Tokyo", after: "Asia/Tokyo" });
    } finally {
      client.release();
    }
  });

  it("uses a positive-offset location date for live and work relationship validity", async () => {
    const target = await fixture("live-kathmandu-date", "Asia/Kathmandu");
    const employee = await actor(
      target, "employee", "live-kathmandu-date-employee", target.locationA,
      "2026-09-18", "2026-09-18"
    );
    if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    await grantLiveScope(target, employee.membershipId, ["create"], ["amount", "time_log"]);
    await publish(target, [assignment(employee.employeeLocationId, {
      localDate: "2026-09-18",
      localStartAt: "2026-09-18T00:30:00",
      localEndAt: "2026-09-18T03:00:00",
      resolvedStartAt: "2026-09-17T18:45:00Z",
      resolvedEndAt: "2026-09-17T21:15:00Z",
      startUtcOffsetSeconds: 20700,
      endUtcOffsetSeconds: 20700
    })]);

    await expect(evaluateAt(target, employee, "2026-09-17T20:00:00Z", "create", ["amount"]))
      .resolves.toMatchObject({ allowed: true, authority: "published_assignment" });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-17T19:00:00Z",
      workEndAt: "2026-09-17T21:00:00Z",
      action: "create",
      fields: ["time_log"]
    })).resolves.toMatchObject({ covered: true, authority: "published_assignment" });
  });

  it("denies draft, prior, revoked, wrong-location, inactive, future, and foreign facts", async () => {
    const target = await fixture("live-negative");
    const employee = await actor(target, "employee", "live-negative-employee", target.locationA);
    const wrongLocation = await actor(target, "employee", "live-negative-wrong", target.locationB);
    const future = await actor(target, "employee", "live-negative-future", target.locationA, "2030-01-01");
    const foreign = await fixture("live-negative-foreign");
    if (employee.employeeLocationId === undefined || wrongLocation.employeeLocationId === undefined ||
        future.employeeLocationId === undefined) throw new Error("Employee locations missing.");

    await createScheduleVersion(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      label: "Draft only",
      idempotencyKey: randomUUID()
    });
    await expect(evaluateLiveLocationAccess(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      action: "create",
      fields: ["amount"]
    })).resolves.toMatchObject({ allowed: false });

    const first = await publish(target, [assignment(employee.employeeLocationId)], "First current");
    const replacement = await publish(target, [assignment(employee.employeeLocationId, {
      localDate: "2026-09-18",
      localStartAt: "2026-09-18T06:00:00",
      localEndAt: "2026-09-18T18:00:00",
      resolvedStartAt: "2026-09-18T10:00:00Z",
      resolvedEndAt: "2026-09-18T22:00:00Z"
    })], "Replacement current");
    await expect(evaluateAt(target, employee, "2026-09-17T12:00:00Z"))
      .resolves.toMatchObject({ allowed: false });
    const oldState = await inspector.query<{ state: string; schedule_status: string }>(
      `SELECT assignment.state,schedule.status AS schedule_status
         FROM bm.shift_assignments assignment
         JOIN bm.schedule_versions schedule
           ON schedule.tenant_id=assignment.tenant_id AND schedule.id=assignment.schedule_version_id
        WHERE assignment.tenant_id=$1 AND assignment.id=$2`,
      [target.tenantId, first.assignmentIds[0]]
    );
    expect(oldState.rows[0]).toEqual({ state: "published", schedule_status: "superseded" });

    await expect(evaluateAt(target, wrongLocation, "2026-09-18T12:00:00Z"))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(target, future, "2026-09-18T12:00:00Z"))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(foreign, { ...employee, membershipId: employee.membershipId }, "2026-09-18T12:00:00Z"))
      .resolves.toMatchObject({ allowed: false });

    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET status='inactive',version=version+1,updated_at=transaction_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, employee.employeeLocationId]
    );
    await expect(evaluateAt(target, employee, "2026-09-18T12:00:00Z"))
      .resolves.toMatchObject({ allowed: false });

    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET status='active',version=version+1,updated_at=transaction_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, employee.employeeLocationId]
    );
    const replacementAssignmentId = replacement.assignmentIds[0];
    if (replacementAssignmentId === undefined) throw new Error("Replacement assignment missing.");
    await revokeShiftAssignment(pool, {
      sessionId: target.owner.sessionId,
      assignmentId: replacementAssignmentId,
      expectedAssignmentVersion: 1,
      expectedScheduleVersion: replacement.version,
      reason: "Synthetic current assignment revoke",
      idempotencyKey: randomUUID()
    });
    await expect(evaluateAt(target, employee, "2026-09-18T12:00:00Z"))
      .resolves.toMatchObject({ allowed: false });
  });

  it("denies platform administrator/support context and revoked identity state", async () => {
    const target = await fixture("live-current-identity");
    const administratorUserId = await identity("live-current-admin");
    await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorUserId]);
    const administratorSession = await session(administratorUserId, target.tenantId);
    await expect(evaluateLiveLocationAccess(pool, {
      sessionId: administratorSession,
      locationId: target.locationA,
      action: "view",
      fields: []
    })).resolves.toMatchObject({ allowed: false });

    const employee = await actor(target, "employee", "live-current-employee", target.locationA);
    if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    await publish(target, [assignment(employee.employeeLocationId)]);
    await inspector.query(
      "UPDATE bm_auth.sessions SET expires_at=statement_timestamp()-interval '1 second' WHERE id=$1",
      [employee.sessionId]
    );
    await expect(evaluateLiveLocationAccess(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      action: "view",
      fields: []
    })).rejects.toMatchObject({ code: "42501" });
    await inspector.query("DELETE FROM bm_auth.sessions WHERE id=$1", [employee.sessionId]);
    await expect(evaluateLiveLocationAccess(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      action: "view",
      fields: []
    })).rejects.toMatchObject({ code: "42501" });
    const replacementSession = await session(employee.userId, target.tenantId);
    await inspector.query("UPDATE bm_auth.users SET status='disabled' WHERE id=$1", [employee.userId]);
    await expect(evaluateLiveLocationAccess(pool, {
      sessionId: replacementSession,
      locationId: target.locationA,
      action: "view",
      fields: []
    })).rejects.toMatchObject({ code: "42501" });
  });
});

describe("BM-010 subject coverage persistence and policy", () => {
  it("atomically resolves the public subject, stores normalized actions/fields, and replays canonically", async () => {
    const target = await fixture("coverage-create");
    const employee = await actor(target, "employee", "coverage-create-employee", target.locationA);
    const other = await actor(target, "employee", "coverage-create-other", target.locationA);
    const key = randomUUID();
    const base = {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      subjectMembershipId: employee.membershipId,
      startsAt: "2026-01-01T00:00:00Z",
      endsAt: openEnd,
      actions: ["create", "view"] as const,
      fields: ["notes", "amount"] as const,
      idempotencyKey: key
    };
    const first = await createTemporaryCoverageGrantForSubject(pool, base);
    const replay = await createTemporaryCoverageGrantForSubject(pool, {
      ...base,
      actions: ["view", "create"],
      fields: ["amount", "notes"]
    });
    expect(replay).toEqual(first);
    expect(first).toMatchObject({
      subjectMembershipId: employee.membershipId,
      actions: ["view", "create"],
      fields: ["amount", "notes"],
      status: "active",
      version: 1
    });
    const stored = await inspector.query<{
      employee_location_assignment_id: string;
      allowed_actions: string[];
      allowed_fields: string[];
      allowed_responsibilities: string[];
    }>(
      `SELECT employee_location_assignment_id,allowed_actions,allowed_fields,allowed_responsibilities
         FROM bm.temporary_coverage_grants WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, first.temporaryCoverageGrantId]
    );
    expect(stored.rows[0]).toEqual({
      employee_location_assignment_id: employee.employeeLocationId,
      allowed_actions: ["view", "create"],
      allowed_fields: ["amount", "notes"],
      allowed_responsibilities: []
    });
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      ...base,
      actions: ["view"],
      fields: ["amount", "notes"]
    })).rejects.toMatchObject({ code: "BM409" });
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      ...base,
      fields: ["amount"]
    })).rejects.toMatchObject({ code: "BM409" });
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      ...base,
      startsAt: "2026-02-01T00:00:00Z"
    })).rejects.toMatchObject({ code: "BM409" });
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      ...base,
      subjectMembershipId: other.membershipId
    })).rejects.toMatchObject({ code: "BM409" });
    expect(await coverageCounts(target)).toEqual({
      grants: 1,
      createAudits: 1,
      revokeAudits: 0,
      events: 1
    });
  });

  it("enforces partner/manager delegation ceiling, self-grant denial, and forged subjects", async () => {
    const target = await fixture("coverage-delegation");
    const employee = await actor(target, "employee", "coverage-delegation-employee", target.locationA);
    const manager = await actor(target, "manager", "coverage-delegation-manager", target.locationA);
    const partner = await actor(target, "partner", "coverage-delegation-partner");
    await grantSchedules(
      target,
      manager.membershipId,
      target.locationA,
      ["approve", "create"],
      ["schedule", "amount"],
      true
    );
    await grantSchedules(
      target,
      partner.membershipId,
      target.locationA,
      ["approve", "view"],
      ["schedule", "notes"],
      true
    );
    const base = {
      locationId: target.locationA,
      subjectMembershipId: employee.membershipId,
      startsAt: "2027-01-01T00:00:00Z",
      endsAt: "2027-02-01T00:00:00Z"
    };
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      sessionId: manager.sessionId,
      ...base,
      actions: ["create"],
      fields: ["amount"],
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ status: "active" });
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      sessionId: manager.sessionId,
      ...base,
      startsAt: "2027-03-01T00:00:00Z",
      endsAt: "2027-04-01T00:00:00Z",
      actions: ["create"],
      fields: ["notes"],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      sessionId: partner.sessionId,
      ...base,
      startsAt: "2027-05-01T00:00:00Z",
      endsAt: "2027-06-01T00:00:00Z",
      actions: ["view"],
      fields: ["notes"],
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ status: "active" });
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      sessionId: manager.sessionId,
      ...base,
      subjectMembershipId: manager.membershipId,
      startsAt: "2027-07-01T00:00:00Z",
      endsAt: "2027-08-01T00:00:00Z",
      actions: ["create"],
      fields: ["amount"],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      ...base,
      subjectMembershipId: randomUUID(),
      startsAt: "2027-09-01T00:00:00Z",
      endsAt: "2027-10-01T00:00:00Z",
      actions: ["view"],
      fields: [],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM422" });
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      ...base,
      locationId: target.locationB,
      actions: ["view"],
      fields: [],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM422" });
    const foreign = await fixture("coverage-delegation-foreign");
    const foreignEmployee = await actor(
      foreign, "employee", "coverage-delegation-foreign-employee", foreign.locationA
    );
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      ...base,
      subjectMembershipId: foreignEmployee.membershipId,
      startsAt: "2027-11-01T00:00:00Z",
      endsAt: "2027-12-01T00:00:00Z",
      actions: ["view"],
      fields: [],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM422" });
    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET status='inactive',version=version+1,updated_at=transaction_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, employee.employeeLocationId]
    );
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      ...base,
      startsAt: "2028-01-01T00:00:00Z",
      endsAt: "2028-02-01T00:00:00Z",
      actions: ["view"],
      fields: [],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM422" });
  });

  it("keeps READ_ONLY support out and FULL support inside one approved action/field fact", async () => {
    const target = await fixture("coverage-support");
    const employee = await actor(target, "employee", "coverage-support-employee", target.locationA);
    const administratorUserId = await identity("coverage-support-admin");
    await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorUserId]);
    const approve = async (
      mode: "READ_ONLY" | "FULL",
      actions: readonly ("view" | "create" | "approve" | "export")[]
    ): Promise<{ readonly grantId: string; readonly sessionId: string }> => {
      const grantId = await requestSupportGrant(pool, {
        tenantId: target.tenantId,
        administratorUserId,
        mode,
        locations: [target.locationA],
        features: ["schedules"],
        actions,
        fields: ["schedule", "amount"],
        startsAt: new Date(Date.now() - 60_000),
        endsAt: new Date(Date.now() + 3_600_000),
        idempotencyKey: randomUUID()
      });
      await approveSupportGrant(pool, {
        tenantId: target.tenantId,
        grantId,
        ownerUserId: target.owner.userId,
        authMethod: "passkey",
        expectedVersion: 1,
        idempotencyKey: randomUUID()
      });
      return { grantId, sessionId: await session(administratorUserId, target.tenantId, grantId) };
    };
    const readOnly = await approve("READ_ONLY", ["view", "export"]);
    const base = {
      locationId: target.locationA,
      subjectMembershipId: employee.membershipId,
      startsAt: "2027-01-01T00:00:00Z",
      endsAt: "2027-02-01T00:00:00Z",
      actions: ["view"] as const,
      fields: ["amount"] as const
    };
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      sessionId: readOnly.sessionId,
      supportGrantId: readOnly.grantId,
      ...base,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });

    const full = await approve("FULL", ["view", "create", "approve"]);
    await expect(createTemporaryCoverageGrantForSubject(pool, {
      sessionId: full.sessionId,
      supportGrantId: full.grantId,
      ...base,
      actions: ["create"],
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ status: "active" });
    await expect(evaluateLiveLocationAccess(pool, {
      sessionId: full.sessionId,
      supportGrantId: full.grantId,
      locationId: target.locationA,
      action: "create",
      fields: ["amount"]
    })).resolves.toMatchObject({ allowed: false });
  });

  it("does not union split action/field grants and revocation stops authority immediately without duplicate effects", async () => {
    const target = await fixture("coverage-non-union");
    const employee = await actor(target, "employee", "coverage-non-union-employee", target.locationA);
    const first = await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      subjectMembershipId: employee.membershipId,
      startsAt: "2026-01-01T00:00:00Z",
      endsAt: openEnd,
      actions: ["create"],
      fields: ["amount"],
      idempotencyKey: randomUUID()
    });
    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      subjectMembershipId: employee.membershipId,
      startsAt: "2026-01-01T00:00:00Z",
      endsAt: openEnd,
      actions: ["view"],
      fields: ["notes"],
      overlapApproved: true,
      idempotencyKey: randomUUID()
    });
    await expect(evaluateLiveLocationAccess(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      action: "create",
      fields: ["notes"]
    })).resolves.toMatchObject({ allowed: false });
    await expect(evaluateLiveLocationAccess(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      action: "create",
      fields: ["amount"]
    })).resolves.toMatchObject({ allowed: true, authority: "temporary_coverage" });

    const key = randomUUID();
    const revokeInput = {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      temporaryCoverageGrantId: first.temporaryCoverageGrantId,
      expectedVersion: 1,
      reason: "Synthetic immediate revoke",
      idempotencyKey: key
    };
    const revoked = await revokeTemporaryCoverageGrantForSubject(pool, revokeInput);
    expect(await revokeTemporaryCoverageGrantForSubject(pool, revokeInput)).toEqual(revoked);
    await expect(revokeTemporaryCoverageGrantForSubject(pool, {
      ...revokeInput,
      expectedVersion: 2
    })).rejects.toMatchObject({ code: "BM409" });
    await expect(revokeTemporaryCoverageGrantForSubject(pool, {
      ...revokeInput,
      reason: "Changed synthetic revoke reason"
    })).rejects.toMatchObject({ code: "BM409" });
    await expect(evaluateLiveLocationAccess(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      action: "create",
      fields: ["amount"]
    })).resolves.toMatchObject({ allowed: false });
    const expectedCounts = {
      grants: 2,
      createAudits: 2,
      revokeAudits: 1,
      events: 3
    };
    expect(await coverageCounts(target)).toEqual(expectedCounts);
    await inspector.query("UPDATE bm_auth.users SET status='disabled' WHERE id=$1", [target.owner.userId]);
    await expect(revokeTemporaryCoverageGrantForSubject(pool, revokeInput))
      .rejects.toMatchObject({ code: "42501" });
    expect(await coverageCounts(target)).toEqual(expectedCounts);
  });

  it("uses half-open explicit windows, exact literal fields, and excludes superseded coverage", async () => {
    const target = await fixture("coverage-window");
    const employee = await actor(target, "employee", "coverage-window-employee", target.locationA);
    const first = await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      subjectMembershipId: employee.membershipId,
      startsAt: "2026-10-01T10:00:00Z",
      endsAt: "2026-10-01T18:00:00Z",
      actions: ["create"],
      fields: ["amount"],
      idempotencyKey: randomUUID()
    });
    await expect(evaluateAt(target, employee, "2026-10-01T09:59:59.999Z"))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(target, employee, "2026-10-01T10:00:00.000Z"))
      .resolves.toMatchObject({ allowed: true, authorityId: first.temporaryCoverageGrantId });
    await expect(evaluateAt(target, employee, "2026-10-01T17:59:59.999Z"))
      .resolves.toMatchObject({ allowed: true });
    await expect(evaluateAt(target, employee, "2026-10-01T18:00:00.000Z"))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(target, employee, "2026-10-01T12:00:00Z", "view", ["amount"]))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(target, employee, "2026-10-01T12:00:00Z", "create", ["notes"]))
      .resolves.toMatchObject({ allowed: false });

    const replacement = await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      subjectMembershipId: employee.membershipId,
      startsAt: "2026-10-01T10:00:00Z",
      endsAt: "2026-10-01T18:00:00Z",
      actions: ["view"],
      fields: ["notes"],
      supersedesGrantId: first.temporaryCoverageGrantId,
      idempotencyKey: randomUUID()
    });
    expect((await inspector.query<{ status: string }>(
      "SELECT status FROM bm.temporary_coverage_grants WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, first.temporaryCoverageGrantId]
    )).rows[0]?.status).toBe("superseded");
    await expect(evaluateAt(target, employee, "2026-10-01T12:00:00Z", "create", ["amount"]))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(target, employee, "2026-10-01T12:00:00Z", "view", ["notes"]))
      .resolves.toMatchObject({ allowed: true, authorityId: replacement.temporaryCoverageGrantId });

    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      subjectMembershipId: employee.membershipId,
      startsAt: "2026-11-01T10:00:00Z",
      endsAt: "2026-11-01T18:00:00Z",
      actions: ["edit"],
      fields: ["*"],
      idempotencyKey: randomUUID()
    });
    await expect(evaluateAt(target, employee, "2026-11-01T12:00:00Z", "edit", ["amount"]))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(target, employee, "2026-11-01T12:00:00Z", "edit", ["*"]))
      .resolves.toMatchObject({ allowed: true });

    await createTemporaryCoverageGrant(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      employeeLocationId: employee.employeeLocationId ?? "",
      startsAt: "2026-12-01T10:00:00Z",
      endsAt: "2026-12-01T18:00:00Z",
      allowedActions: ["create"],
      responsibilities: [],
      overlapApproved: false,
      idempotencyKey: randomUUID()
    });
    await expect(evaluateAt(target, employee, "2026-12-01T12:00:00Z", "create", ["amount"]))
      .resolves.toMatchObject({ allowed: false });
    await expect(evaluateAt(target, employee, "2026-12-01T12:00:00Z", "create", []))
      .resolves.toMatchObject({ allowed: true, authority: "temporary_coverage" });
  });
});

describe("BM-010 personal schedule projection", () => {
  it("pages deterministic self-only past/future history without requiring an active relationship", async () => {
    const target = await fixture("personal-page");
    const employee = await actor(target, "employee", "personal-page-employee", target.locationA);
    const coworker = await actor(target, "employee", "personal-page-coworker", target.locationA);
    if (employee.employeeLocationId === undefined || coworker.employeeLocationId === undefined) {
      throw new Error("Employee locations missing.");
    }
    await publish(target, [
      assignment(employee.employeeLocationId, {
        localDate: "2026-09-16",
        localStartAt: "2026-09-16T06:00:00",
        localEndAt: "2026-09-16T18:00:00",
        resolvedStartAt: "2026-09-16T10:00:00Z",
        resolvedEndAt: "2026-09-16T22:00:00Z"
      }),
      assignment(employee.employeeLocationId),
      assignment(employee.employeeLocationId, {
        localDate: "2026-09-18",
        localStartAt: "2026-09-18T06:00:00",
        localEndAt: "2026-09-18T18:00:00",
        resolvedStartAt: "2026-09-18T10:00:00Z",
        resolvedEndAt: "2026-09-18T22:00:00Z"
      }),
      assignment(coworker.employeeLocationId, {
        localDate: "2026-09-19",
        localStartAt: "2026-09-19T06:00:00",
        localEndAt: "2026-09-19T18:00:00",
        resolvedStartAt: "2026-09-19T10:00:00Z",
        resolvedEndAt: "2026-09-19T22:00:00Z"
      })
    ]);
    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET status='inactive',version=version+1,updated_at=transaction_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, employee.employeeLocationId]
    );

    const seen: string[] = [];
    let after: { localDate: string; resolvedStartAt: string; assignmentId: string } | undefined;
    let snapshot: string | undefined;
    do {
      const page = await listPersonalSchedulePage(pool, {
        sessionId: employee.sessionId,
        ...(after === undefined ? {} : { after }),
        limit: 1
      });
      if (page === null) throw new Error("Personal schedule unexpectedly denied.");
      snapshot ??= JSON.stringify(page.snapshot);
      expect(JSON.stringify(page.snapshot)).toBe(snapshot);
      expect(page.items).toHaveLength(1);
      expect(page.items[0]?.subjectMembershipId).toBe(employee.membershipId);
      seen.push(page.items[0]?.assignmentId ?? "missing");
      after = page.nextKey ?? undefined;
      if (!page.hasMore) break;
    } while (after !== undefined);
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
    const full = await listPersonalSchedulePage(pool, { sessionId: employee.sessionId, limit: 100 });
    expect(full?.items.map((item) => item.assignmentId)).toEqual(seen);
    expect(full?.items.some((item) => item.subjectMembershipId === coworker.membershipId)).toBe(false);
    const foreign = await fixture("personal-page-foreign");
    const foreignSelectedSession = await session(employee.userId, foreign.tenantId);
    await expect(listPersonalSchedulePage(pool, {
      sessionId: foreignSelectedSession,
      limit: 100
    })).resolves.toBeNull();

    await expect(evaluateLiveLocationAccess(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      action: "view",
      fields: []
    })).resolves.toMatchObject({ allowed: false });
  });

  it("retains superseded/revoked own facts, advances projection revision, and denies revoked membership", async () => {
    const target = await fixture("personal-history");
    const employee = await actor(target, "employee", "personal-history-employee", target.locationA);
    if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    const first = await publish(target, [assignment(employee.employeeLocationId)], "Historical first");
    const before = await listPersonalSchedulePage(pool, { sessionId: employee.sessionId, limit: 50 });
    const second = await publish(target, [assignment(employee.employeeLocationId, {
      localDate: "2026-09-18",
      localStartAt: "2026-09-18T06:00:00",
      localEndAt: "2026-09-18T18:00:00",
      resolvedStartAt: "2026-09-18T10:00:00Z",
      resolvedEndAt: "2026-09-18T22:00:00Z"
    })], "Historical replacement");
    const replacement = await listPersonalSchedulePage(pool, { sessionId: employee.sessionId, limit: 50 });
    expect(replacement?.snapshot.projectionVersion).toBeGreaterThan(before?.snapshot.projectionVersion ?? 0);
    expect(replacement?.items.some((item) => item.assignmentId === first.assignmentIds[0] && item.state === "superseded"))
      .toBe(true);
    const historicalSchedule = await inspector.query<{ status: string }>(
      "SELECT status FROM bm.schedule_versions WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, first.scheduleVersionId]
    );
    expect(historicalSchedule.rows[0]?.status).toBe("superseded");

    const current = replacement?.items.find((item) => item.assignmentId === second.assignmentIds[0]);
    if (current === undefined) throw new Error("Current personal assignment missing.");
    const schedule = await inspector.query<{ version: number }>(
      "SELECT version FROM bm.schedule_versions WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, current.scheduleVersionId]
    );
    await revokeShiftAssignment(pool, {
      sessionId: target.owner.sessionId,
      assignmentId: current.assignmentId,
      expectedAssignmentVersion: current.version,
      expectedScheduleVersion: schedule.rows[0]?.version ?? 0,
      reason: "Synthetic history revoke",
      idempotencyKey: randomUUID()
    });
    const revoked = await listPersonalSchedulePage(pool, { sessionId: employee.sessionId, limit: 50 });
    expect(revoked?.items.some((item) => item.assignmentId === current.assignmentId && item.state === "revoked"))
      .toBe(true);

    await inspector.query(
      `UPDATE bm.tenant_memberships
          SET status='revoked',revoked_at=transaction_timestamp(),version=version+1,
              updated_at=transaction_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, employee.membershipId]
    );
    await expect(listPersonalSchedulePage(pool, { sessionId: employee.sessionId, limit: 50 }))
      .resolves.toBeNull();
  });
});

describe("BM-010 work coverage", () => {
  it("requires one full no-grace assignment interval", async () => {
    const target = await fixture("work-assignment");
    const employee = await actor(target, "employee", "work-assignment-employee", target.locationA);
    if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
    await grantLiveScope(target, employee.membershipId, ["create"], ["time_log"]);
    await publish(target, [assignment(employee.employeeLocationId)]);
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-17T10:00:00Z",
      workEndAt: "2026-09-17T22:00:00Z",
      action: "create",
      fields: ["time_log"]
    })).resolves.toMatchObject({ covered: true, authority: "published_assignment" });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-17T10:00:00Z",
      workEndAt: "2026-09-17T22:00:00Z",
      action: "settings",
      fields: ["time_log"]
    })).resolves.toMatchObject({ covered: false });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-17T10:00:00Z",
      workEndAt: "2026-09-17T22:00:00Z",
      action: "create",
      fields: ["payroll_amount"]
    })).resolves.toMatchObject({ covered: false });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-17T09:45:00Z",
      workEndAt: "2026-09-17T10:15:00Z",
      action: "create",
      fields: ["time_log"]
    })).resolves.toMatchObject({ covered: false });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-17T21:45:00Z",
      workEndAt: "2026-09-17T22:15:00Z",
      action: "create",
      fields: ["time_log"]
    })).resolves.toMatchObject({ covered: false });
    const replacement = await publish(target, [assignment(employee.employeeLocationId, {
      localDate: "2026-09-18",
      localStartAt: "2026-09-18T06:00:00",
      localEndAt: "2026-09-18T18:00:00",
      resolvedStartAt: "2026-09-18T10:00:00Z",
      resolvedEndAt: "2026-09-18T22:00:00Z"
    })], "Work history replacement");
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-17T10:00:00Z",
      workEndAt: "2026-09-17T22:00:00Z",
      action: "create",
      fields: ["time_log"]
    })).resolves.toMatchObject({ covered: false });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-18T10:00:00Z",
      workEndAt: "2026-09-18T22:00:00Z",
      action: "create",
      fields: ["time_log"]
    })).resolves.toMatchObject({ covered: true });
    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET status='inactive',version=version+1,updated_at=transaction_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, employee.employeeLocationId]
    );
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-18T10:00:00Z",
      workEndAt: "2026-09-18T22:00:00Z",
      action: "create",
      fields: ["time_log"]
    })).resolves.toMatchObject({ covered: false });
    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET status='active',version=version+1,updated_at=transaction_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, employee.employeeLocationId]
    );
    const replacementAssignmentId = replacement.assignmentIds[0];
    if (replacementAssignmentId === undefined) throw new Error("Replacement assignment missing.");
    await revokeShiftAssignment(pool, {
      sessionId: target.owner.sessionId,
      assignmentId: replacementAssignmentId,
      expectedAssignmentVersion: 1,
      expectedScheduleVersion: replacement.version,
      reason: "Synthetic work assignment revoke",
      idempotencyKey: randomUUID()
    });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-18T10:00:00Z",
      workEndAt: "2026-09-18T22:00:00Z",
      action: "create",
      fields: ["time_log"]
    })).resolves.toMatchObject({ covered: false });
  });

  it("does not union adjacent temporary facts and loses revoked/history-only authority", async () => {
    const target = await fixture("work-non-union");
    const employee = await actor(target, "employee", "work-non-union-employee", target.locationA);
    const first = await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      subjectMembershipId: employee.membershipId,
      startsAt: "2026-09-17T10:00:00Z",
      endsAt: "2026-09-17T14:00:00Z",
      actions: ["create"],
      fields: ["time_log"],
      idempotencyKey: randomUUID()
    });
    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      subjectMembershipId: employee.membershipId,
      startsAt: "2026-09-17T14:00:00Z",
      endsAt: "2026-09-17T18:00:00Z",
      actions: ["create"],
      fields: ["time_log"],
      idempotencyKey: randomUUID()
    });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-17T11:00:00Z",
      workEndAt: "2026-09-17T17:00:00Z",
      action: "create",
      fields: ["time_log"]
    })).resolves.toMatchObject({ covered: false });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-17T10:00:00Z",
      workEndAt: "2026-09-17T14:00:00Z",
      action: "create",
      fields: ["time_log"]
    })).resolves.toMatchObject({ covered: true, authority: "temporary_coverage" });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-17T10:00:00Z",
      workEndAt: "2026-09-17T14:00:00Z",
      action: "view",
      fields: ["time_log"]
    })).resolves.toMatchObject({ covered: false });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-17T10:00:00Z",
      workEndAt: "2026-09-17T14:00:00Z",
      action: "create",
      fields: ["notes"]
    })).resolves.toMatchObject({ covered: false });
    await revokeTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      temporaryCoverageGrantId: first.temporaryCoverageGrantId,
      expectedVersion: 1,
      reason: "Synthetic work revoke",
      idempotencyKey: randomUUID()
    });
    await expect(evaluateWorkCoverage(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      workStartAt: "2026-09-17T10:00:00Z",
      workEndAt: "2026-09-17T14:00:00Z",
      action: "create",
      fields: ["time_log"]
    })).resolves.toMatchObject({ covered: false });
  });
});

describe("BM-010 private storage and capability ACLs", () => {
  it("keeps projection storage and caller-controlled clock helpers unavailable to runtime roles", async () => {
    const result = await inspector.query<{
      forced_rls: boolean;
      app_table_read: boolean;
      worker_table_read: boolean;
      app_live_execute: boolean;
      app_clock_execute: boolean;
      app_scope_execute: boolean;
      app_work_execute: boolean;
      worker_live_execute: boolean;
      worker_work_execute: boolean;
      timezone_setting_count: number;
    }>(
      `SELECT relation.relforcerowsecurity AS forced_rls,
              has_table_privilege('bm_app','bm.personal_schedule_projection_versions','SELECT')
                AS app_table_read,
              has_table_privilege('bm_worker','bm.personal_schedule_projection_versions','SELECT')
                AS worker_table_read,
              has_function_privilege('bm_app',
                'bm.evaluate_live_location_access(uuid,uuid,uuid,text,text[])','EXECUTE')
                AS app_live_execute,
              has_function_privilege('bm_app',
                'bm.evaluate_live_location_access_at(uuid,uuid,uuid,text,text[],timestamptz)','EXECUTE')
                AS app_clock_execute,
              has_function_privilege('bm_app',
                'bm.schedule_scope_authorized(uuid,uuid,uuid,uuid,uuid,text[],text[],timestamptz,boolean,boolean)',
                'EXECUTE') AS app_scope_execute,
              has_function_privilege('bm_app',
                'bm.evaluate_work_coverage(uuid,uuid,timestamptz,timestamptz,text,text[])','EXECUTE')
                AS app_work_execute,
              has_function_privilege('bm_worker',
                'bm.evaluate_live_location_access(uuid,uuid,uuid,text,text[])','EXECUTE')
                AS worker_live_execute,
              has_function_privilege('bm_worker',
                'bm.evaluate_work_coverage(uuid,uuid,timestamptz,timestamptz,text,text[])','EXECUTE')
                AS worker_work_execute,
              (SELECT count(*)::int
                 FROM pg_proc function
                 JOIN pg_namespace function_namespace ON function_namespace.oid=function.pronamespace
                 CROSS JOIN LATERAL unnest(COALESCE(function.proconfig, ARRAY[]::text[])) AS setting(value)
                WHERE function_namespace.nspname='bm'
                  AND function.proname IN (
                    'schedule_scope_authorized','evaluate_live_subject_fact_at',
                    'evaluate_live_location_access_at','evaluate_live_location_access',
                    'evaluate_work_coverage'
                  )
                  AND lower(setting.value) LIKE 'timezone=%') AS timezone_setting_count
         FROM pg_class relation
         JOIN pg_namespace namespace ON namespace.oid=relation.relnamespace
        WHERE namespace.nspname='bm'
          AND relation.relname='personal_schedule_projection_versions'`
    );
    expect(result.rows[0]).toEqual({
      forced_rls: true,
      app_table_read: false,
      worker_table_read: false,
      app_live_execute: true,
      app_clock_execute: false,
      app_scope_execute: false,
      app_work_execute: true,
      worker_live_execute: false,
      worker_work_execute: false,
      timezone_setting_count: 0
    });
  });
});
