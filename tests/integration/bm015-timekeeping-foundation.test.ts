import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createTenantFoundation,
  delegatePermission,
  getOwnPay,
  listEmployeeLocations,
  listTimeLogs,
  listUnscheduledWork,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  reviewUnscheduledWork,
  setEffectiveRate,
  setPayday,
  submitUnscheduledWork,
  correctUnscheduledWork,
  type DatabasePool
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

async function fixture(label: string): Promise<Fixture> {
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
    timezone: "America/New_York",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  await inspector.query(
    `INSERT INTO bm.locations
       (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
        currency_precision,pnc_window_cutoff,business_day_cutoff)
     VALUES ($1,$2,$3,$4,'gas_station','America/New_York','USD',2,'22:00','04:00')`,
    [tenantId, otherLocationId, legalEntityId, `Synthetic ${label} other`]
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
