import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createScheduleVersion,
  createDatabasePool,
  createTemporaryCoverageGrantForSubject,
  createTenantFoundation,
  createTimeLog,
  delegatePermission,
  getOwnPay,
  listEmployeeLocations,
  listTimeLogs,
  listUnscheduledWork,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  revokeShiftAssignment,
  reviewUnscheduledWork,
  setEffectiveRate,
  setPayday,
  submitUnscheduledWork,
  correctTimeLog,
  correctUnscheduledWork,
  withApplicationTransaction,
  type DatabasePool,
  type PublishedAssignmentInput
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) {
  throw new Error("BM-015 integration tests require isolated test database URLs.");
}

const pool = createDatabasePool(runtimeUrl);
const inspector = createDatabasePool(migrationUrl);

interface Actor {
  readonly userId: string;
  readonly membershipId: string;
  readonly sessionId: string;
  readonly employeeLocationId?: string;
}

interface Fixture {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly locationId: string;
  readonly otherLocationId: string;
  readonly owner: Actor;
}

interface WeekTimes {
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly rateStart: string;
  readonly splitAt: string;
  readonly logStart: string;
  readonly breakStart: string;
  readonly breakEnd: string;
  readonly logEnd: string;
  readonly payDate: string;
}

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`,
    name: `Synthetic ${label}`,
    emailVerified: true
  });
}

async function session(userId: string, tenantId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',
             statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenantId]
  );
  return id;
}

async function fixture(label: string, timezone = "America/New_York"): Promise<Fixture> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  const otherLocationId = randomUUID();
  await createTenantFoundation(pool, {
    tenantId,
    legalEntityId,
    locationId,
    tenantName: `Synthetic ${label} tenant`,
    legalEntityName: `Synthetic ${label} entity`,
    locationName: `Synthetic ${label} location`,
    locationType: "gas_station",
    timezone,
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  await inspector.query(
    `INSERT INTO bm.locations
       (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
        currency_precision,pnc_window_cutoff,business_day_cutoff)
       VALUES ($1,$2,$3,$4,'gas_station',$5,'USD',2,'22:00','04:00')`,
    [tenantId, otherLocationId, legalEntityId, `Synthetic ${label} other`, timezone]
  );
  const ownerUserId = await identity(`${label}-owner`);
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
  return {
    tenantId,
    legalEntityId,
    locationId,
    otherLocationId,
    owner: {
      userId: ownerUserId,
      membershipId: ownerMembershipId,
      sessionId: await session(ownerUserId, tenantId)
    }
  };
}

async function employee(target: Fixture, label: string, locationId = target.locationId): Promise<Actor> {
  const userId = await identity(label);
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
    locationId,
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

async function manager(target: Fixture, label: string, locationId = target.locationId): Promise<Actor> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role: "manager",
    idempotencyKey: randomUUID()
  });
  const employeeLocationId = await assignLocation(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    membershipId,
    locationId,
    role: "manager",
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

async function grantOperations(
  target: Fixture,
  subjectMembershipId: string,
  locationId: string,
  actions: readonly ("view" | "create" | "edit" | "cancel" | "approve" | "manage_settings")[]
): Promise<void> {
  await delegatePermission(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectMembershipId,
    grant: {
      locationId,
      feature: "operations",
      actions,
      fields: ["operations.*", "payroll"],
      canDelegate: false
    },
    idempotencyKey: randomUUID()
  });
}

async function grantScheduleWorkCoverage(
  target: Fixture,
  subjectMembershipId: string,
  locationId = target.locationId
): Promise<void> {
  await delegatePermission(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectMembershipId,
    grant: {
      locationId,
      feature: "schedules",
      actions: ["create"],
      fields: ["operations.*"],
      canDelegate: false
    },
    idempotencyKey: randomUUID()
  });
}

function scheduledAssignment(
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

async function publishSchedule(
  target: Fixture,
  assignments: readonly PublishedAssignmentInput[],
  label = "BM-015 correction schedule"
): Promise<{ readonly version: number; readonly assignmentIds: readonly string[] }> {
  const draft = await createScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    locationId: target.locationId,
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
  return { version: published.version, assignmentIds: published.assignmentIds };
}

async function scheduledLogFixture(
  label: string,
  assignmentOverrides: Partial<PublishedAssignmentInput> = {},
  initial: {
    readonly startsAt?: string;
    readonly endsAt?: string;
    readonly breaks?: readonly { readonly startsAt: string; readonly endsAt: string }[];
  } = {}
) {
  const target = await fixture(label);
  const subject = await employee(target, `${label}-employee`);
  const employeeLocationId = requireEmployeeLocationId(subject, `${label} employee`);
  await grantOperations(target, subject.membershipId, target.locationId, ["view", "create", "edit"]);
  await grantScheduleWorkCoverage(target, subject.membershipId);
  const published = await publishSchedule(target, [scheduledAssignment(employeeLocationId, assignmentOverrides)], label);
  const assignmentId = published.assignmentIds[0];
  if (assignmentId === undefined) throw new Error("Published assignment missing.");
  const log = await createTimeLog(pool, {
    sessionId: subject.sessionId,
    locationId: target.locationId,
    employeeLocationId,
    shiftAssignmentId: assignmentId,
    startsAt: initial.startsAt ?? "2026-09-17T11:00:00Z",
    endsAt: initial.endsAt ?? "2026-09-17T15:00:00Z",
    breaks: initial.breaks ?? [],
    idempotencyKey: randomUUID()
  });
  return { target, subject, employeeLocationId, assignmentId, scheduleVersion: published.version, log };
}

async function timeLogSideEffects(
  tenantId: string,
  timeLogId: string,
  idempotencyKey?: string,
  actorUserId?: string
) {
  const result = await inspector.query<{
    current_version: number;
    current_revision_id: string;
    revision_count: string;
    break_count: string;
    audit_count: string;
    outbox_count: string;
    idempotency_count: string;
    current_worked_seconds: string;
  }>(
    `SELECT log.current_version,
            log.current_revision_id,
            (SELECT count(*) FROM bm.time_log_revisions WHERE tenant_id=$1 AND time_log_id=$2) AS revision_count,
            (SELECT count(*) FROM bm.time_log_breaks b
              JOIN bm.time_log_revisions r ON r.tenant_id=b.tenant_id AND r.id=b.time_log_revision_id
             WHERE r.tenant_id=$1 AND r.time_log_id=$2) AS break_count,
            (SELECT count(*) FROM bm.audit_events
              WHERE tenant_id=$1 AND record_type='time_log' AND record_id=$2) AS audit_count,
            (SELECT count(*) FROM bm.outbox_events
              WHERE tenant_id=$1 AND aggregate_type='time_log' AND aggregate_id=$2) AS outbox_count,
            (SELECT count(*) FROM bm.idempotency_records
              WHERE tenant_id=$1 AND operation='timekeeping.time_log.correct'
                AND ($3::text IS NULL OR idempotency_key=$3)
                AND ($4::uuid IS NULL OR actor_id=$4)) AS idempotency_count,
            revision.worked_seconds::text AS current_worked_seconds
       FROM bm.time_logs log
       JOIN bm.time_log_revisions revision
         ON revision.tenant_id=log.tenant_id AND revision.id=log.current_revision_id
      WHERE log.tenant_id=$1 AND log.id=$2`,
    [tenantId, timeLogId, idempotencyKey ?? null, actorUserId ?? null]
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("Missing time log side-effect snapshot.");
  return row;
}

async function currentWeekTimes(database: DatabasePool): Promise<WeekTimes> {
  const result = await database.query<WeekTimes>(
    `WITH basis AS (
       SELECT (((statement_timestamp() AT TIME ZONE 'America/New_York')::date -
         ((EXTRACT(ISODOW FROM (statement_timestamp() AT TIME ZONE 'America/New_York')::date)::integer - 1) * interval '1 day'))::date) AS period_start
     )
     SELECT to_char(period_start, 'YYYY-MM-DD') AS "periodStart",
            to_char(period_start + 6, 'YYYY-MM-DD') AS "periodEnd",
            bm.operations_utc_text((period_start::timestamp + time '00:00') AT TIME ZONE 'America/New_York') AS "rateStart",
            bm.operations_utc_text((period_start::timestamp + time '11:00') AT TIME ZONE 'America/New_York') AS "splitAt",
            bm.operations_utc_text((period_start::timestamp + time '09:00') AT TIME ZONE 'America/New_York') AS "logStart",
            bm.operations_utc_text((period_start::timestamp + time '10:00') AT TIME ZONE 'America/New_York') AS "breakStart",
            bm.operations_utc_text((period_start::timestamp + time '10:15') AT TIME ZONE 'America/New_York') AS "breakEnd",
            bm.operations_utc_text((period_start::timestamp + time '13:00') AT TIME ZONE 'America/New_York') AS "logEnd",
            to_char(period_start + 10, 'YYYY-MM-DD') AS "payDate"
       FROM basis`
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("Could not resolve current test week.");
  return row;
}

async function timeLogState(tenantId: string, timeLogId: string) {
  return (await inspector.query<{ current_state: string; current_version: number }>(
    "SELECT current_state, current_version FROM bm.time_logs WHERE tenant_id=$1 AND id=$2",
    [tenantId, timeLogId]
  )).rows[0];
}

function requireEmployeeLocationId(actor: Actor, label: string): string {
  if (actor.employeeLocationId === undefined) {
    throw new Error(`${label} fixture did not create an employee-location assignment.`);
  }
  return actor.employeeLocationId;
}

function requireApprovedTimeLogId(record: { readonly approved_time_log_id: string | null }, label: string): string {
  if (record.approved_time_log_id === null) {
    throw new Error(`${label} did not link an approved time log.`);
  }
  return record.approved_time_log_id;
}

afterAll(async () => {
  await pool.end();
  await inspector.end();
});

describe("BM-015 timekeeping foundation", () => {
  it("revalidates scheduled corrections that remain fully contained, including exact boundaries", async () => {
    const { target, subject, log } = await scheduledLogFixture("bm015-correct-contained");

    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T11:00:00Z",
      endsAt: "2026-09-17T15:00:00Z",
      breaks: [],
      notes: "fully contained",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ id: log.id, version: 2, status: "active" });
    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: 2,
      startsAt: "2026-09-17T10:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "starts exactly at coverage start",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ id: log.id, version: 3, status: "active" });
    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: 3,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T22:00:00Z",
      breaks: [],
      notes: "ends exactly at coverage end",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ id: log.id, version: 4, status: "active" });
  });

  it("rejects scheduled corrections that are partial, outside, grace-only, or cross-fragment", async () => {
    const { target, subject, log } = await scheduledLogFixture("bm015-correct-rejects");
    const rejected: readonly [string, string, string][] = [
      ["partially before the shift", "2026-09-17T09:45:00Z", "2026-09-17T10:15:00Z"],
      ["partially after the shift", "2026-09-17T21:45:00Z", "2026-09-17T22:15:00Z"],
      ["entirely before the shift", "2026-09-17T09:30:00Z", "2026-09-17T09:45:00Z"],
      ["entirely after the shift", "2026-09-17T22:15:00Z", "2026-09-17T22:45:00Z"],
      ["covered only by live-access grace", "2026-09-17T09:40:00Z", "2026-09-17T09:55:00Z"]
    ];
    for (const [notes, startsAt, endsAt] of rejected) {
      const key = randomUUID();
      const before = await timeLogSideEffects(target.tenantId, log.id, key, subject.userId);
      await expect(correctTimeLog(pool, {
        sessionId: subject.sessionId,
        locationId: target.locationId,
        timeLogId: log.id,
        expectedVersion: log.version,
        startsAt,
        endsAt,
        breaks: [],
        notes,
        idempotencyKey: key
      })).rejects.toMatchObject({ code: "42501" });
      expect(await timeLogSideEffects(target.tenantId, log.id, key, subject.userId)).toEqual(before);
    }

    const second = await scheduledLogFixture("bm015-correct-fragments", {
      localEndAt: "2026-09-17T10:00:00",
      resolvedEndAt: "2026-09-17T14:00:00Z"
    }, {
      startsAt: "2026-09-17T11:00:00Z",
      endsAt: "2026-09-17T13:00:00Z"
    });
    await publishSchedule(second.target, [
      scheduledAssignment(second.employeeLocationId, {
        localDate: "2026-09-18",
        localStartAt: "2026-09-18T06:00:00",
        localEndAt: "2026-09-18T10:00:00",
        resolvedStartAt: "2026-09-18T10:00:00Z",
        resolvedEndAt: "2026-09-18T14:00:00Z"
      }),
      scheduledAssignment(second.employeeLocationId, {
        localDate: "2026-09-18",
        localStartAt: "2026-09-18T10:00:00",
        localEndAt: "2026-09-18T14:00:00",
        resolvedStartAt: "2026-09-18T14:00:00Z",
        resolvedEndAt: "2026-09-18T18:00:00Z"
      })
    ], "BM-015 adjacent fragments");
    await expect(correctTimeLog(pool, {
      sessionId: second.subject.sessionId,
      locationId: second.target.locationId,
      timeLogId: second.log.id,
      expectedVersion: second.log.version,
      startsAt: "2026-09-18T11:00:00Z",
      endsAt: "2026-09-18T17:00:00Z",
      breaks: [],
      notes: "crosses two fragments",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
  });

  it("keeps overnight and DST correction coverage and elapsed seconds exact", async () => {
    const overnight = await scheduledLogFixture("bm015-correct-overnight", {
      localDate: "2026-09-17",
      localStartAt: "2026-09-17T20:00:00",
      localEndAt: "2026-09-18T02:00:00",
      resolvedStartAt: "2026-09-18T00:00:00Z",
      resolvedEndAt: "2026-09-18T06:00:00Z"
    }, { startsAt: "2026-09-18T01:00:00Z", endsAt: "2026-09-18T03:00:00Z" });
    await expect(correctTimeLog(pool, {
      sessionId: overnight.subject.sessionId,
      locationId: overnight.target.locationId,
      timeLogId: overnight.log.id,
      expectedVersion: overnight.log.version,
      startsAt: "2026-09-18T00:30:00Z",
      endsAt: "2026-09-18T05:30:00Z",
      breaks: [],
      notes: "valid overnight correction",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ version: 2 });
    await expect(correctTimeLog(pool, {
      sessionId: overnight.subject.sessionId,
      locationId: overnight.target.locationId,
      timeLogId: overnight.log.id,
      expectedVersion: 2,
      startsAt: "2026-09-17T23:30:00Z",
      endsAt: "2026-09-18T01:00:00Z",
      breaks: [],
      notes: "invalid overnight outside",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });

    const spring = await scheduledLogFixture("bm015-correct-spring", {
      localDate: "2026-03-08",
      localStartAt: "2026-03-08T01:30:00",
      localEndAt: "2026-03-08T03:30:00",
      resolvedStartAt: "2026-03-08T06:30:00Z",
      resolvedEndAt: "2026-03-08T07:30:00Z",
      startUtcOffsetSeconds: -18000,
      endUtcOffsetSeconds: -14400
    }, { startsAt: "2026-03-08T06:45:00Z", endsAt: "2026-03-08T07:15:00Z" });
    await correctTimeLog(pool, {
      sessionId: spring.subject.sessionId,
      locationId: spring.target.locationId,
      timeLogId: spring.log.id,
      expectedVersion: spring.log.version,
      startsAt: "2026-03-08T06:30:00Z",
      endsAt: "2026-03-08T07:30:00Z",
      breaks: [],
      notes: "spring-forward exact elapsed",
      idempotencyKey: randomUUID()
    });
    expect((await timeLogSideEffects(spring.target.tenantId, spring.log.id)).current_worked_seconds).toBe("3600.000000");

    const fall = await scheduledLogFixture("bm015-correct-fall", {
      localDate: "2026-11-01",
      localStartAt: "2026-11-01T00:30:00",
      localEndAt: "2026-11-01T02:30:00",
      resolvedStartAt: "2026-11-01T04:30:00Z",
      resolvedEndAt: "2026-11-01T07:30:00Z",
      startUtcOffsetSeconds: -14400,
      endUtcOffsetSeconds: -18000
    }, { startsAt: "2026-11-01T05:00:00Z", endsAt: "2026-11-01T06:00:00Z" });
    await correctTimeLog(pool, {
      sessionId: fall.subject.sessionId,
      locationId: fall.target.locationId,
      timeLogId: fall.log.id,
      expectedVersion: fall.log.version,
      startsAt: "2026-11-01T04:30:00Z",
      endsAt: "2026-11-01T07:30:00Z",
      breaks: [],
      notes: "fall-back exact elapsed",
      idempotencyKey: randomUUID()
    });
    expect((await timeLogSideEffects(fall.target.tenantId, fall.log.id)).current_worked_seconds).toBe("10800.000000");
  });

  it("revalidates breaks after coverage and deducts valid breaks once", async () => {
    const { target, subject, log } = await scheduledLogFixture("bm015-correct-breaks", {}, {
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T18:00:00Z",
      breaks: [{ startsAt: "2026-09-17T13:00:00Z", endsAt: "2026-09-17T13:30:00Z" }]
    });
    const invalidKey = randomUUID();
    const before = await timeLogSideEffects(target.tenantId, log.id, invalidKey, subject.userId);
    await expect(withApplicationTransaction(pool, (client) => client.query(
      `SELECT bm.correct_time_log($1,NULL,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7::smallint,$8::jsonb,$9,$10)`,
      [subject.sessionId, target.locationId, log.id, log.version, "2026-09-17T14:00:00Z",
        "2026-09-17T18:00:00Z", 0, JSON.stringify([{ starts_at: "2026-09-17T13:00:00Z", ends_at: "2026-09-17T13:30:00Z" }]),
        "invalid break now outside corrected interval", invalidKey]
    ))).rejects.toMatchObject({ code: "BM422" });
    expect(await timeLogSideEffects(target.tenantId, log.id, invalidKey, subject.userId)).toEqual(before);

    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T14:00:00Z",
      endsAt: "2026-09-17T18:00:00Z",
      breaks: [{ startsAt: "2026-09-17T15:00:00Z", endsAt: "2026-09-17T15:30:00Z" }],
      notes: "valid break inside corrected interval",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ version: 2 });
    expect((await timeLogSideEffects(target.tenantId, log.id)).current_worked_seconds).toBe("12600.000000");
  });

  it("allows self, manager, and temporary-authorized corrections only with valid current coverage", async () => {
    const selfCase = await scheduledLogFixture("bm015-correct-self");
    await expect(correctTimeLog(pool, {
      sessionId: selfCase.subject.sessionId,
      locationId: selfCase.target.locationId,
      timeLogId: selfCase.log.id,
      expectedVersion: selfCase.log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "self valid coverage",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ version: 2 });

    const managerCase = await scheduledLogFixture("bm015-correct-manager");
    const authorizedManager = await manager(managerCase.target, "bm015-correct-manager-user");
    await grantOperations(managerCase.target, authorizedManager.membershipId, managerCase.target.locationId, ["edit", "view"]);
    await expect(correctTimeLog(pool, {
      sessionId: authorizedManager.sessionId,
      locationId: managerCase.target.locationId,
      timeLogId: managerCase.log.id,
      expectedVersion: managerCase.log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "manager valid coverage",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ version: 2 });

    const temporary = await fixture("bm015-correct-temporary");
    const tempSubject = await employee(temporary, "bm015-correct-temporary-employee");
    const tempEmployeeLocationId = requireEmployeeLocationId(tempSubject, "temporary employee");
    await grantOperations(temporary, tempSubject.membershipId, temporary.locationId, ["view", "create", "edit"]);
    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: temporary.owner.sessionId,
      locationId: temporary.locationId,
      subjectMembershipId: tempSubject.membershipId,
      startsAt: "2026-09-17T10:00:00Z",
      endsAt: "2026-09-17T18:00:00Z",
      actions: ["create"],
      fields: ["operations.*"],
      reason: "Synthetic BM-015 temporary work coverage",
      idempotencyKey: randomUUID()
    });
    const tempLog = await createTimeLog(pool, {
      sessionId: tempSubject.sessionId,
      locationId: temporary.locationId,
      employeeLocationId: tempEmployeeLocationId,
      shiftAssignmentId: randomUUID(),
      startsAt: "2026-09-17T11:00:00Z",
      endsAt: "2026-09-17T12:00:00Z",
      breaks: [],
      idempotencyKey: randomUUID()
    });
    await expect(correctTimeLog(pool, {
      sessionId: tempSubject.sessionId,
      locationId: temporary.locationId,
      timeLogId: tempLog.id,
      expectedVersion: tempLog.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "temporary valid coverage",
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ version: 2 });
    await expect(correctTimeLog(pool, {
      sessionId: tempSubject.sessionId,
      locationId: temporary.locationId,
      timeLogId: tempLog.id,
      expectedVersion: 2,
      startsAt: "2026-09-17T17:30:00Z",
      endsAt: "2026-09-17T18:30:00Z",
      breaks: [],
      notes: "temporary outside coverage",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
  });

  it("keeps rejected outside-coverage corrections side-effect free and preserves unscheduled review path", async () => {
    const { target, subject, employeeLocationId, log } = await scheduledLogFixture("bm015-correct-exploit");
    await setEffectiveRate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      hourlyRate: "12.00",
      currency: "USD",
      effectiveFrom: "2026-09-14T00:00:00Z",
      effectiveUntil: null,
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    });
    await setPayday(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      periodStart: "2026-09-14",
      periodEnd: "2026-09-20",
      payDate: "2026-09-25",
      workweekPolicyId: null,
      scheduleLabel: "Weekly",
      idempotencyKey: randomUUID()
    });
    const beforePay = await getOwnPay(pool, { sessionId: subject.sessionId, limit: 10 });
    const key = randomUUID();
    const before = await timeLogSideEffects(target.tenantId, log.id, key, subject.userId);
    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T21:45:00Z",
      endsAt: "2026-09-17T22:30:00Z",
      breaks: [],
      notes: "original exploit partial overlap",
      idempotencyKey: key
    })).rejects.toMatchObject({ code: "42501" });
    expect(await timeLogSideEffects(target.tenantId, log.id, key, subject.userId)).toEqual(before);
    const pendingPay = await getOwnPay(pool, { sessionId: subject.sessionId, limit: 10 });
    expect(pendingPay.items.map((item) => {
      const entry = item as Record<string, unknown>;
      return {
        employee_location_id: entry.employee_location_id,
        worked_seconds: entry.worked_seconds,
        earned: entry.earned,
        due: entry.due
      };
    })).toEqual(beforePay.items.map((item) => {
      const entry = item as Record<string, unknown>;
      return {
        employee_location_id: entry.employee_location_id,
        worked_seconds: entry.worked_seconds,
        earned: entry.earned,
        due: entry.due
      };
    }));

    const exception = await submitUnscheduledWork(pool, {
      sessionId: subject.sessionId,
      employeeLocationId,
      startsAt: "2026-09-17T21:45:00Z",
      endsAt: "2026-09-17T22:30:00Z",
      breaks: [],
      reason: "Extra work requires review",
      idempotencyKey: randomUUID()
    });
    expect(exception.state).toBe("pending");
    expect(exception.approved_time_log_id).toBeNull();
    const afterPendingPay = await getOwnPay(pool, { sessionId: subject.sessionId, limit: 10 });
    expect(afterPendingPay.items.map((item) => {
      const entry = item as Record<string, unknown>;
      return {
        employee_location_id: entry.employee_location_id,
        worked_seconds: entry.worked_seconds,
        earned: entry.earned,
        due: entry.due
      };
    })).toEqual(beforePay.items.map((item) => {
      const entry = item as Record<string, unknown>;
      return {
        employee_location_id: entry.employee_location_id,
        worked_seconds: entry.worked_seconds,
        earned: entry.earned,
        due: entry.due
      };
    }));
  });

  it("preserves idempotency replay, conflict, one-winner concurrency, and current schedule revocation behavior", async () => {
    const { target, subject, assignmentId, scheduleVersion, log } = await scheduledLogFixture("bm015-correct-idempotency");
    const key = randomUUID();
    const input = {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "idempotent valid correction",
      idempotencyKey: key
    } as const;
    const first = await correctTimeLog(pool, input);
    await expect(correctTimeLog(pool, input)).resolves.toEqual(first);
    expect((await timeLogSideEffects(target.tenantId, log.id, key, subject.userId)).revision_count).toBe("2");
    await expect(correctTimeLog(pool, {
      ...input,
      endsAt: "2026-09-17T17:00:00Z"
    })).rejects.toMatchObject({ conflictKind: "IDEMPOTENCY_CONFLICT" });

    const race = await scheduledLogFixture("bm015-correct-race");
    const raceA = correctTimeLog(pool, {
      sessionId: race.subject.sessionId,
      locationId: race.target.locationId,
      timeLogId: race.log.id,
      expectedVersion: race.log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "race A",
      idempotencyKey: randomUUID()
    });
    const raceB = correctTimeLog(pool, {
      sessionId: race.subject.sessionId,
      locationId: race.target.locationId,
      timeLogId: race.log.id,
      expectedVersion: race.log.version,
      startsAt: "2026-09-17T13:00:00Z",
      endsAt: "2026-09-17T17:00:00Z",
      breaks: [],
      notes: "race B",
      idempotencyKey: randomUUID()
    });
    const settled = await Promise.allSettled([raceA, raceB]);
    expect(settled.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(settled.filter((item) => item.status === "rejected")).toHaveLength(1);
    expect((await timeLogSideEffects(race.target.tenantId, race.log.id)).revision_count).toBe("2");

    await revokeShiftAssignment(pool, {
      sessionId: target.owner.sessionId,
      assignmentId,
      expectedAssignmentVersion: 1,
      expectedScheduleVersion: scheduleVersion,
      reason: "Synthetic BM-015 current coverage revocation",
      idempotencyKey: randomUUID()
    });
    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: first.version,
      startsAt: "2026-09-17T13:00:00Z",
      endsAt: "2026-09-17T15:00:00Z",
      breaks: [],
      notes: "current schedule revoked",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
  });

  it("keeps cross-location, removed-assignment, and unauthorized corrections nondisclosing", async () => {
    const { target, subject, assignmentId, scheduleVersion, log } = await scheduledLogFixture("bm015-correct-private");
    const unauthorized = await employee(target, "bm015-correct-private-other");
    await grantOperations(target, unauthorized.membershipId, target.locationId, ["edit", "view"]);

    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.otherLocationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "wrong location",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await expect(correctTimeLog(pool, {
      sessionId: unauthorized.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "not original author",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await revokeShiftAssignment(pool, {
      sessionId: target.owner.sessionId,
      assignmentId,
      expectedAssignmentVersion: 1,
      expectedScheduleVersion: scheduleVersion,
      reason: "Synthetic removed assignment",
      idempotencyKey: randomUUID()
    });
    await expect(correctTimeLog(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      timeLogId: log.id,
      expectedVersion: log.version,
      startsAt: "2026-09-17T12:00:00Z",
      endsAt: "2026-09-17T16:00:00Z",
      breaks: [],
      notes: "removed assignment",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
  });

  it("keeps one unscheduled-work economic log through correction and re-review", async () => {
    const target = await fixture("bm015-rereview");
    const subject = await employee(target, "bm015-rereview-employee");
    const subjectEmployeeLocationId = requireEmployeeLocationId(subject, "rereview employee");
    const submitted = await submitUnscheduledWork(pool, {
      sessionId: subject.sessionId,
      employeeLocationId: subjectEmployeeLocationId,
      startsAt: "2026-09-21T14:00:00Z",
      endsAt: "2026-09-21T18:00:00Z",
      breaks: [],
      reason: "Missed scheduled entry",
      idempotencyKey: randomUUID()
    });
    const approved = await reviewUnscheduledWork(pool, {
      sessionId: target.owner.sessionId,
      exceptionId: submitted.id,
      expectedVersion: submitted.version,
      decision: "approve",
      notes: "approved",
      idempotencyKey: randomUUID()
    });
    const linkedLogId = requireApprovedTimeLogId(approved, "initial approval");
    expect(linkedLogId).toEqual(expect.any(String));
    expect(await timeLogState(target.tenantId, linkedLogId)).toMatchObject({
      current_state: "active",
      current_version: 1
    });

    const corrected = await correctUnscheduledWork(pool, {
      sessionId: subject.sessionId,
      exceptionId: submitted.id,
      expectedVersion: approved.version,
      startsAt: "2026-09-21T15:00:00Z",
      endsAt: "2026-09-21T19:00:00Z",
      breaks: [],
      reason: "Corrected missed scheduled entry",
      idempotencyKey: randomUUID()
    });
    expect(corrected.state).toBe("pending");
    expect(corrected.approved_time_log_id).toBe(linkedLogId);
    expect(await timeLogState(target.tenantId, linkedLogId)).toMatchObject({
      current_state: "cancelled",
      current_version: 2
    });
    expect((await listTimeLogs(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId
    }))?.items.map((item) => item.id)).not.toContain(linkedLogId);

    const reapproved = await reviewUnscheduledWork(pool, {
      sessionId: target.owner.sessionId,
      exceptionId: submitted.id,
      expectedVersion: corrected.version,
      decision: "approve",
      notes: "re-approved after correction",
      idempotencyKey: randomUUID()
    });
    expect(reapproved.approved_time_log_id).toBe(linkedLogId);
    expect(await timeLogState(target.tenantId, linkedLogId)).toMatchObject({
      current_state: "active",
      current_version: 3
    });
    const logCount = await inspector.query<{ count: string }>(
      "SELECT count(*) FROM bm.time_logs WHERE tenant_id=$1 AND unscheduled_work_id=$2",
      [target.tenantId, submitted.id]
    );
    expect(logCount.rows[0]?.count).toBe("1");
    expect((await listTimeLogs(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId
    }))?.items).toContainEqual(expect.objectContaining({
      id: linkedLogId,
      starts_at: "2026-09-21T15:00:00+00:00",
      ends_at: "2026-09-21T19:00:00+00:00"
    }));
  });

  it("checks current operations authority for non-self mutations before reserving commands", async () => {
    const target = await fixture("bm015-authority");
    const subject = await employee(target, "bm015-authority-employee");
    const subjectEmployeeLocationId = requireEmployeeLocationId(subject, "authority employee");
    const ungrantedManager = await manager(target, "bm015-authority-manager");
    const before = await inspector.query<{ exceptions: string; commands: string }>(
      `SELECT
         (SELECT count(*) FROM bm.unscheduled_work WHERE tenant_id=$1) AS exceptions,
         (SELECT count(*) FROM bm.idempotency_records
           WHERE tenant_id=$1 AND operation='timekeeping.unscheduled.submit') AS commands`,
      [target.tenantId]
    );
    await expect(submitUnscheduledWork(pool, {
      sessionId: ungrantedManager.sessionId,
      locationId: target.locationId,
      employeeLocationId: subjectEmployeeLocationId,
      startsAt: "2026-09-22T14:00:00Z",
      endsAt: "2026-09-22T18:00:00Z",
      breaks: [],
      reason: "Manager entered without delegation",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    const after = await inspector.query<{ exceptions: string; commands: string }>(
      `SELECT
         (SELECT count(*) FROM bm.unscheduled_work WHERE tenant_id=$1) AS exceptions,
         (SELECT count(*) FROM bm.idempotency_records
           WHERE tenant_id=$1 AND operation='timekeeping.unscheduled.submit') AS commands`,
      [target.tenantId]
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it("filters location-scoped read lists per row when no location parameter is supplied", async () => {
    const target = await fixture("bm015-lists");
    const subjectA = await employee(target, "bm015-lists-a", target.locationId);
    const subjectB = await employee(target, "bm015-lists-b", target.otherLocationId);
    const employeeLocationA = requireEmployeeLocationId(subjectA, "location A employee");
    const employeeLocationB = requireEmployeeLocationId(subjectB, "location B employee");
    const reviewer = await manager(target, "bm015-lists-manager", target.locationId);
    await grantOperations(target, reviewer.membershipId, target.locationId, ["view"]);

    const exceptionA = await submitUnscheduledWork(pool, {
      sessionId: subjectA.sessionId,
      employeeLocationId: employeeLocationA,
      startsAt: "2026-09-23T14:00:00Z",
      endsAt: "2026-09-23T18:00:00Z",
      breaks: [],
      reason: "Location A missed work",
      idempotencyKey: randomUUID()
    });
    const exceptionB = await submitUnscheduledWork(pool, {
      sessionId: subjectB.sessionId,
      employeeLocationId: employeeLocationB,
      startsAt: "2026-09-23T14:00:00Z",
      endsAt: "2026-09-23T18:00:00Z",
      breaks: [],
      reason: "Location B missed work",
      idempotencyKey: randomUUID()
    });
    const approvedA = await reviewUnscheduledWork(pool, {
      sessionId: target.owner.sessionId,
      exceptionId: exceptionA.id,
      expectedVersion: exceptionA.version,
      decision: "approve",
      idempotencyKey: randomUUID()
    });
    const approvedB = await reviewUnscheduledWork(pool, {
      sessionId: target.owner.sessionId,
      exceptionId: exceptionB.id,
      expectedVersion: exceptionB.version,
      decision: "approve",
      idempotencyKey: randomUUID()
    });

    const reviewable = await listUnscheduledWork(pool, {
      sessionId: reviewer.sessionId,
      limit: 10
    });
    expect(reviewable.items.map((item) => item.id)).toContain(exceptionA.id);
    expect(reviewable.items.map((item) => item.id)).not.toContain(exceptionB.id);
    expect(new Set(reviewable.items.map((item) => item.location_id))).toEqual(new Set([target.locationId]));

    const employeeLocations = await listEmployeeLocations(pool, {
      sessionId: reviewer.sessionId,
      limit: 10
    });
    expect(employeeLocations.items.map((item) => item.id)).toContain(employeeLocationA);
    expect(employeeLocations.items.map((item) => item.id)).not.toContain(employeeLocationB);
    expect(new Set(employeeLocations.items.map((item) => item.location_id))).toEqual(new Set([target.locationId]));

    const visibleLogs = await listTimeLogs(pool, {
      sessionId: reviewer.sessionId,
      limit: 10
    });
    expect(visibleLogs?.items.map((item) => item.id)).toContain(requireApprovedTimeLogId(approvedA, "location A approval"));
    expect(visibleLogs?.items.map((item) => item.id)).not.toContain(requireApprovedTimeLogId(approvedB, "location B approval"));
    expect(new Set(visibleLogs?.items.map((item) => item.location_id))).toEqual(new Set([target.locationId]));
  });

  it("rejects overlapping effective rates as a state conflict", async () => {
    const target = await fixture("bm015-rates");
    const subject = await employee(target, "bm015-rates-employee");
    const subjectEmployeeLocationId = requireEmployeeLocationId(subject, "rate employee");
    await setEffectiveRate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId: subjectEmployeeLocationId,
      hourlyRate: "12.00",
      currency: "USD",
      effectiveFrom: "2026-09-21T00:00:00Z",
      effectiveUntil: "2026-09-28T00:00:00Z",
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    });
    await expect(setEffectiveRate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId: subjectEmployeeLocationId,
      hourlyRate: "13.00",
      currency: "USD",
      effectiveFrom: "2026-09-24T00:00:00Z",
      effectiveUntil: null,
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ conflictKind: "STATE_CONFLICT" });
  });

  it("projects own pay from active approved time logs, rates, breaks, and payday coverage", async () => {
    const target = await fixture("bm015-pay");
    const subject = await employee(target, "bm015-pay-employee");
    const subjectEmployeeLocationId = requireEmployeeLocationId(subject, "pay employee");
    const week = await currentWeekTimes(inspector);
    await setEffectiveRate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId: subjectEmployeeLocationId,
      hourlyRate: "10.00",
      currency: "USD",
      effectiveFrom: week.rateStart,
      effectiveUntil: week.splitAt,
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    });
    await setEffectiveRate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId: subjectEmployeeLocationId,
      hourlyRate: "20.00",
      currency: "USD",
      effectiveFrom: week.splitAt,
      effectiveUntil: null,
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    });
    await setPayday(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId: subjectEmployeeLocationId,
      periodStart: week.periodStart,
      periodEnd: week.periodEnd,
      payDate: week.payDate,
      workweekPolicyId: null,
      scheduleLabel: "Weekly",
      idempotencyKey: randomUUID()
    });
    const exception = await submitUnscheduledWork(pool, {
      sessionId: subject.sessionId,
      employeeLocationId: subjectEmployeeLocationId,
      startsAt: week.logStart,
      endsAt: week.logEnd,
      breaks: [{ startsAt: week.breakStart, endsAt: week.breakEnd }],
      reason: "Forgot to clock in",
      idempotencyKey: randomUUID()
    });
    await reviewUnscheduledWork(pool, {
      sessionId: target.owner.sessionId,
      exceptionId: exception.id,
      expectedVersion: exception.version,
      decision: "approve",
      notes: "approved for pay projection",
      idempotencyKey: randomUUID()
    });

    const ownPay = await getOwnPay(pool, {
      sessionId: subject.sessionId,
      limit: 10
    });
    const item = ownPay.items.find((entry) =>
      typeof entry === "object" && entry !== null &&
      "employee_location_id" in entry &&
      entry.employee_location_id === subjectEmployeeLocationId
    ) as Record<string, unknown> | undefined;
    expect(item).toMatchObject({
      employee_location_id: subjectEmployeeLocationId,
      location_id: target.locationId,
      period_start: week.periodStart,
      period_end: week.periodEnd,
      status: "estimated",
      earned: { currency: "USD", minor_units: "5750" },
      paid: { currency: "USD", minor_units: "0" },
      due: { currency: "USD", minor_units: "5750" },
      next_pay_date: week.payDate,
      pending_exception_ids: []
    });
    expect(Number(item?.worked_seconds)).toBe(13_500);
    expect(item?.calculation_version).toEqual(expect.any(String));
    expect(item?.pay_schedule_id).toEqual(expect.any(String));
    expect(item?.earning_segments).toEqual([
      expect.objectContaining({ hourly_rate: "10.000000", divisor_seconds_per_hour: "3600" }),
      expect.objectContaining({ hourly_rate: "20.000000", divisor_seconds_per_hour: "3600" })
    ]);
  });
});
