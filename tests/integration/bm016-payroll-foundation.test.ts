import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  allocateRecordedPayment,
  assignLocation,
  createDatabasePool,
  createPayout,
  createTenantFoundation,
  decideEmployeeAdvance,
  getAuthorizedAdvance,
  getOwnPay,
  listAdvanceRepaymentHistory,
  listAuthorizedAdvances,
  listOwnAdvances,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  recordAdvanceRepayment,
  requestOwnAdvance,
  reverseAdvanceRepayment,
  reviewUnscheduledWork,
  setEffectiveRate,
  setPayday,
  submitUnscheduledWork,
  type DatabasePool
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) {
  throw new Error("BM-016 integration tests require isolated test database URLs.");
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
  readonly owner: Actor;
}

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`,
    name: `Synthetic ${label}`,
    emailVerified: true
  });
}

async function session(userId: string, tenantId: string | null): Promise<string> {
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
  const ownerUserId = await identity(`${label}-owner`);
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
  return {
    tenantId,
    legalEntityId,
    locationId,
    owner: {
      userId: ownerUserId,
      membershipId: ownerMembershipId,
      sessionId: await session(ownerUserId, tenantId)
    }
  };
}

async function employee(target: Fixture, label: string): Promise<Actor> {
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

function requireEmployeeLocationId(actor: Actor): string {
  if (actor.employeeLocationId === undefined) throw new Error("Missing employee-location fixture.");
  return actor.employeeLocationId;
}

async function currentWeekTimes(database: DatabasePool) {
  const result = await database.query<{
    periodStart: string;
    periodEnd: string;
    rateStart: string;
    logStart: string;
    logEnd: string;
    payDate: string;
  }>(
    `WITH basis AS (
       SELECT (((statement_timestamp() AT TIME ZONE 'America/New_York')::date -
         ((EXTRACT(ISODOW FROM (statement_timestamp() AT TIME ZONE 'America/New_York')::date)::integer - 1) * interval '1 day'))::date) AS period_start
     )
     SELECT to_char(period_start, 'YYYY-MM-DD') AS "periodStart",
            to_char(period_start + 6, 'YYYY-MM-DD') AS "periodEnd",
            bm.operations_utc_text((period_start::timestamp + time '00:00') AT TIME ZONE 'America/New_York') AS "rateStart",
            bm.operations_utc_text((period_start::timestamp + time '09:00') AT TIME ZONE 'America/New_York') AS "logStart",
            bm.operations_utc_text((period_start::timestamp + time '13:00') AT TIME ZONE 'America/New_York') AS "logEnd",
            to_char(period_start + 10, 'YYYY-MM-DD') AS "payDate"
       FROM basis`
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("Could not resolve current test week.");
  return row;
}

afterAll(async () => {
  await Promise.all([pool.end(), inspector.end()]);
});

describe("BM-016 payroll Foundation", () => {
  it("projects own pay with allocation-backed paid and due values", async () => {
    const target = await fixture("bm016-own-pay");
    const subject = await employee(target, "bm016-own-pay-employee");
    const employeeLocationId = requireEmployeeLocationId(subject);
    const week = await currentWeekTimes(inspector);
    await setEffectiveRate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      hourlyRate: "10.00",
      currency: "USD",
      effectiveFrom: week.rateStart,
      effectiveUntil: null,
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    });
    await setPayday(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      periodStart: week.periodStart,
      periodEnd: week.periodEnd,
      payDate: week.payDate,
      workweekPolicyId: null,
      scheduleLabel: "Weekly",
      idempotencyKey: randomUUID()
    });
    const exception = await submitUnscheduledWork(pool, {
      sessionId: subject.sessionId,
      employeeLocationId,
      startsAt: week.logStart,
      endsAt: week.logEnd,
      breaks: [],
      reason: "Forgot to record payroll shift",
      idempotencyKey: randomUUID()
    });
    await reviewUnscheduledWork(pool, {
      sessionId: target.owner.sessionId,
      exceptionId: exception.id,
      expectedVersion: exception.version,
      decision: "approve",
      idempotencyKey: randomUUID()
    });
    const before = await getOwnPay(pool, { sessionId: subject.sessionId, limit: 10 });
    const beforeItem = before.items.find((item) =>
      typeof item === "object" && item !== null && "employee_location_id" in item &&
      item.employee_location_id === employeeLocationId
    ) as Record<string, unknown> | undefined;
    expect(beforeItem).toMatchObject({
      earned: { currency: "USD", minor_units: "4000" },
      paid: { currency: "USD", minor_units: "0" },
      due: { currency: "USD", minor_units: "4000" },
      monetary_rounding_policy_id: "half_away_from_zero_v1"
    });
    const payScheduleId = beforeItem?.pay_schedule_id;
    if (typeof payScheduleId !== "string") throw new Error("OwnPay did not expose a pay schedule id.");
    const payout = await createPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      occurredAt: "2026-09-24T16:00:00Z",
      method: "Cash",
      purpose: "Payroll",
      amount: { currency: "USD", minorUnits: "2500" },
      paySubjectId: employeeLocationId,
      idempotencyKey: randomUUID()
    });
    if (!("economicEventId" in payout) || payout.economicEventId === null) {
      throw new Error("Payroll payout did not expose an economic event id.");
    }
    await allocateRecordedPayment(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      paymentEventId: payout.economicEventId,
      expectedPaymentVersion: payout.version,
      amount: { currency: "USD", minorUnits: "2500" },
      payPeriodId: payScheduleId,
      idempotencyKey: randomUUID()
    });
    const after = await getOwnPay(pool, { sessionId: subject.sessionId, limit: 10 });
    const afterItem = after.items.find((item) =>
      typeof item === "object" && item !== null && "employee_location_id" in item &&
      item.employee_location_id === employeeLocationId
    ) as Record<string, unknown> | undefined;
    expect(afterItem).toMatchObject({
      earned: { currency: "USD", minor_units: "4000" },
      paid: { currency: "USD", minor_units: "2500" },
      due: { currency: "USD", minor_units: "1500" },
      payment_event_ids: [payout.economicEventId]
    });
  });

  it("supports partial advance disbursement, repayment, reversal, replay and over-repayment rejection", async () => {
    const target = await fixture("bm016-advance");
    const subject = await employee(target, "bm016-advance-employee");
    const employeeLocationId = requireEmployeeLocationId(subject);
    const requested = await requestOwnAdvance(pool, {
      sessionId: subject.sessionId,
      employeeLocationId,
      amount: { currency: "USD", minorUnits: "20000" },
      requestedDate: "2026-09-24",
      idempotencyKey: randomUUID()
    });
    expect((await listOwnAdvances(pool, { sessionId: subject.sessionId })).items.map((item) => item.id))
      .toContain(requested.id);
    const approved = await decideEmployeeAdvance(pool, {
      sessionId: target.owner.sessionId,
      advanceId: requested.id,
      expectedVersion: requested.version,
      decision: "approve",
      idempotencyKey: randomUUID()
    });
    expect(approved).toMatchObject({
      state: "approved",
      payment_status: "unpaid",
      approved_amount: { currency: "USD", minor_units: "20000" },
      outstanding_amount: { currency: "USD", minor_units: "0" },
      undisbursed_amount: { currency: "USD", minor_units: "20000" }
    });
    const payout = await createPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      occurredAt: "2026-09-24T16:00:00Z",
      method: "Cash",
      purpose: "Payroll",
      amount: { currency: "USD", minorUnits: "10000" },
      paySubjectId: employeeLocationId,
      idempotencyKey: randomUUID()
    });
    if (!("economicEventId" in payout) || payout.economicEventId === null) throw new Error("Missing payment event id.");
    await allocateRecordedPayment(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      paymentEventId: payout.economicEventId,
      expectedPaymentVersion: payout.version,
      amount: { currency: "USD", minorUnits: "10000" },
      advanceId: approved.id,
      idempotencyKey: randomUUID()
    });
    expect(await getAuthorizedAdvance(pool, {
      sessionId: target.owner.sessionId,
      advanceId: approved.id
    })).toMatchObject({
      payment_status: "partly_recorded",
      disbursed_amount: { currency: "USD", minor_units: "10000" },
      outstanding_amount: { currency: "USD", minor_units: "10000" },
      undisbursed_amount: { currency: "USD", minor_units: "10000" }
    });
    const repayKey = randomUUID();
    const repayment = await recordAdvanceRepayment(pool, {
      sessionId: target.owner.sessionId,
      advanceId: approved.id,
      amount: { currency: "USD", minorUnits: "6000" },
      actualRepaymentAt: "2026-09-23T17:00:00Z",
      idempotencyKey: repayKey
    });
    expect(await recordAdvanceRepayment(pool, {
      sessionId: target.owner.sessionId,
      advanceId: approved.id,
      amount: { currency: "USD", minorUnits: "6000" },
      actualRepaymentAt: "2026-09-23T17:00:00Z",
      idempotencyKey: repayKey
    })).toEqual(repayment);
    await expect(recordAdvanceRepayment(pool, {
      sessionId: target.owner.sessionId,
      advanceId: approved.id,
      amount: { currency: "USD", minorUnits: "5000" },
      actualRepaymentAt: "2026-09-23T18:00:00Z",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ conflictKind: "STATE_CONFLICT" });
    expect(await getAuthorizedAdvance(pool, {
      sessionId: target.owner.sessionId,
      advanceId: approved.id
    })).toMatchObject({
      net_repaid_amount: { currency: "USD", minor_units: "6000" },
      outstanding_amount: { currency: "USD", minor_units: "4000" }
    });
    await reverseAdvanceRepayment(pool, {
      sessionId: target.owner.sessionId,
      repaymentId: repayment.id,
      reason: "Recorded against the wrong cash envelope",
      idempotencyKey: randomUUID()
    });
    await expect(reverseAdvanceRepayment(pool, {
      sessionId: target.owner.sessionId,
      repaymentId: repayment.id,
      reason: "Duplicate reversal",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ conflictKind: "STATE_CONFLICT" });
    expect(await getAuthorizedAdvance(pool, {
      sessionId: target.owner.sessionId,
      advanceId: approved.id
    })).toMatchObject({
      net_repaid_amount: { currency: "USD", minor_units: "0" },
      outstanding_amount: { currency: "USD", minor_units: "10000" }
    });
    expect((await listAdvanceRepaymentHistory(pool, {
      sessionId: target.owner.sessionId,
      advanceId: approved.id
    }))?.items).toHaveLength(1);
  });

  it("does not reveal private pending requests to unrelated employees or unpermitted managers", async () => {
    const target = await fixture("bm016-privacy");
    const subject = await employee(target, "bm016-privacy-employee");
    const outsider = await employee(target, "bm016-privacy-outsider");
    const requested = await requestOwnAdvance(pool, {
      sessionId: subject.sessionId,
      employeeLocationId: requireEmployeeLocationId(subject),
      amount: { currency: "USD", minorUnits: "5000" },
      requestedDate: "2026-09-24",
      idempotencyKey: randomUUID()
    });
    expect(await getAuthorizedAdvance(pool, {
      sessionId: outsider.sessionId,
      advanceId: requested.id
    })).toBeNull();
    expect((await listAuthorizedAdvances(pool, { sessionId: outsider.sessionId })).items)
      .toEqual([]);
  });
});
