import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Ajv2020 from "../../packages/contracts/node_modules/ajv/dist/2020.js";
import addFormats from "../../packages/contracts/node_modules/ajv-formats/dist/index.js";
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
const schemaPath = resolve(process.cwd(), "docs/m0/contracts/schemas.json");
const schemaDocument = JSON.parse(readFileSync(schemaPath, "utf8")) as unknown;
const schemaUri = pathToFileURL(schemaPath).href;
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, strictTypes: false });
addFormats(ajv);
ajv.addSchema(schemaDocument, schemaUri);
const validateOwnPayPage = ajv.compile({ $ref: `${schemaUri}#/$defs/OwnPayPage` });
const validateRepaymentHistoryPage = ajv.compile({ $ref: `${schemaUri}#/$defs/AdvanceRepaymentPage` });
const validateMutationReceipt = ajv.compile({ $ref: `${schemaUri}#/$defs/MutationReceipt` });

function expectSchema(value: unknown, validate: ReturnType<typeof ajv.compile>, label: string): void {
  expect(validate(value), `${label}: ${ajv.errorsText(validate.errors)}`).toBe(true);
}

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
  readonly currency: string;
  readonly currencyPrecision: number;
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

async function fixture(
  label: string,
  options: { readonly currency?: string; readonly currencyPrecision?: number } = {}
): Promise<Fixture> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  const currency = options.currency ?? "USD";
  const currencyPrecision = options.currencyPrecision ?? 2;
  await createTenantFoundation(pool, {
    tenantId,
    legalEntityId,
    locationId,
    tenantName: `Synthetic ${label} tenant`,
    legalEntityName: `Synthetic ${label} entity`,
    locationName: `Synthetic ${label} location`,
    locationType: "gas_station",
    timezone: "America/New_York",
    currency,
    currencyPrecision,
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
    },
    currency,
    currencyPrecision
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
    oneSecondStart: string;
    oneSecondEnd: string;
    twoSecondEnd: string;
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
            bm.operations_utc_text((period_start::timestamp + time '10:00') AT TIME ZONE 'America/New_York') AS "oneSecondStart",
            bm.operations_utc_text((period_start::timestamp + time '10:00:01') AT TIME ZONE 'America/New_York') AS "oneSecondEnd",
            bm.operations_utc_text((period_start::timestamp + time '10:00:02') AT TIME ZONE 'America/New_York') AS "twoSecondEnd",
            to_char(period_start + 10, 'YYYY-MM-DD') AS "payDate"
       FROM basis`
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("Could not resolve current test week.");
  return row;
}

async function configuredEmployeePay(
  label: string,
  options: { readonly currency?: string; readonly currencyPrecision?: number } = {}
) {
  const target = await fixture(label, options);
  const subject = await employee(target, `${label}-employee`);
  const employeeLocationId = requireEmployeeLocationId(subject);
  const week = await currentWeekTimes(inspector);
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
  return { target, subject, employeeLocationId, week };
}

async function approveWork(
  target: Fixture,
  subject: Actor,
  employeeLocationId: string,
  startsAt: string,
  endsAt: string,
  reason = "Forgot to record payroll shift"
) {
  const exception = await submitUnscheduledWork(pool, {
    sessionId: subject.sessionId,
    employeeLocationId,
    startsAt,
    endsAt,
    breaks: [],
    reason,
    idempotencyKey: randomUUID()
  });
  await reviewUnscheduledWork(pool, {
    sessionId: target.owner.sessionId,
    exceptionId: exception.id,
    expectedVersion: exception.version,
    decision: "approve",
    idempotencyKey: randomUUID()
  });
}

async function addExactSeconds(instant: string, seconds: string): Promise<string> {
  const result = await inspector.query<{ value: string }>(
    "SELECT bm.operations_utc_text($1::timestamptz + ($2::numeric * interval '1 second')) AS value",
    [instant, seconds]
  );
  const value = result.rows[0]?.value;
  if (value === undefined) throw new Error("Could not calculate exact fixture duration.");
  return value;
}

async function currentTestInstant(): Promise<string> {
  const result = await inspector.query<{ value: string }>(
    "SELECT bm.operations_utc_text(statement_timestamp()) AS value"
  );
  const value = result.rows[0]?.value;
  if (value === undefined) throw new Error("Could not resolve the current test instant.");
  return value;
}

async function ownPayItem(sessionId: string, employeeLocationId: string): Promise<Record<string, unknown>> {
  const page = await getOwnPay(pool, { sessionId, limit: 10 });
  expectSchema(page, validateOwnPayPage, "OwnPayPage response");
  const item = page.items.find((entry) =>
    typeof entry === "object" && entry !== null && "employee_location_id" in entry &&
    entry.employee_location_id === employeeLocationId
  ) as Record<string, unknown> | undefined;
  if (item === undefined) throw new Error("OwnPay item was not returned for the employee-location fixture.");
  return item;
}

afterAll(async () => {
  await Promise.all([pool.end(), inspector.end()]);
});

describe("BM-016 payroll Foundation", () => {
  it("honors configured currency precision 0 through 9 at the exported OwnPay boundary", async () => {
    const expectedByPrecision = [
      "5", "49", "494", "4938", "49383", "493827", "4938268", "49382680", "493826800", "4938268000"
    ] as const;

    for (let precision = 0; precision <= 9; precision += 1) {
      const configured = await configuredEmployeePay(`bm016-precision-${precision}`, {
        currency: "XTS",
        currencyPrecision: precision
      });
      await setEffectiveRate(pool, {
        sessionId: configured.target.owner.sessionId,
        locationId: configured.target.locationId,
        employeeLocationId: configured.employeeLocationId,
        hourlyRate: "1.234567",
        currency: "XTS",
        effectiveFrom: configured.week.rateStart,
        effectiveUntil: null,
        calculationPolicyId: randomUUID(),
        idempotencyKey: randomUUID()
      });
      await approveWork(configured.target, configured.subject, configured.employeeLocationId,
        configured.week.logStart, configured.week.logEnd);
      expect(await ownPayItem(configured.subject.sessionId, configured.employeeLocationId)).toMatchObject({
        earned: { currency: "XTS", minor_units: expectedByPrecision[precision] },
        paid: { currency: "XTS", minor_units: "0" },
        due: { currency: "XTS", minor_units: expectedByPrecision[precision] },
        monetary_precision: precision,
        monetary_rounding_policy_id: "half_away_from_zero_v1"
      });
    }
  });

  it.each([
    { precision: 7, hourlyRate: "0.000001", belowSeconds: "36178.2", tieSeconds: "36180", aboveSeconds: "36181.8" },
    { precision: 8, hourlyRate: "0.000001", belowSeconds: "3617.82", tieSeconds: "3618", aboveSeconds: "3618.18" },
    { precision: 9, hourlyRate: "0.000001", belowSeconds: "361.782", tieSeconds: "361.8", aboveSeconds: "361.818" }
  ])("rounds precision $precision below/tie/above once and derives allocation-backed paid/due", async ({
    precision, hourlyRate, belowSeconds, tieSeconds, aboveSeconds
  }) => {
    for (const [boundary, seconds, expected] of [
      ["below", belowSeconds, "100"],
      ["tie", tieSeconds, "101"],
      ["above", aboveSeconds, "101"]
    ] as const) {
      const configured = await configuredEmployeePay(`bm016-precision-${precision}-${boundary}`, {
        currency: "XTS",
        currencyPrecision: precision
      });
      await setEffectiveRate(pool, {
        sessionId: configured.target.owner.sessionId,
        locationId: configured.target.locationId,
        employeeLocationId: configured.employeeLocationId,
        hourlyRate,
        currency: "XTS",
        effectiveFrom: configured.week.rateStart,
        effectiveUntil: null,
        calculationPolicyId: randomUUID(),
        idempotencyKey: randomUUID()
      });
      const endsAt = await addExactSeconds(configured.week.oneSecondStart, seconds);
      await approveWork(configured.target, configured.subject, configured.employeeLocationId,
        configured.week.oneSecondStart, endsAt);
      const before = await ownPayItem(configured.subject.sessionId, configured.employeeLocationId);
      expect(before).toMatchObject({
        earned: { currency: "XTS", minor_units: expected },
        paid: { currency: "XTS", minor_units: "0" },
        due: { currency: "XTS", minor_units: expected },
        monetary_precision: precision
      });

      if (boundary === "tie") {
        const payScheduleId = before.pay_schedule_id;
        if (typeof payScheduleId !== "string") throw new Error("OwnPay did not expose a pay schedule id.");
        const payout = await createPayout(pool, {
          sessionId: configured.target.owner.sessionId,
          locationId: configured.target.locationId,
          occurredAt: await currentTestInstant(),
          method: "Cash",
          purpose: "Payroll",
          amount: { currency: "XTS", minorUnits: "40" },
          paySubjectId: configured.employeeLocationId,
          idempotencyKey: randomUUID()
        });
        if (!("economicEventId" in payout) || payout.economicEventId === null) throw new Error("Missing payment event id.");
        await allocateRecordedPayment(pool, {
          sessionId: configured.target.owner.sessionId,
          locationId: configured.target.locationId,
          employeeLocationId: configured.employeeLocationId,
          paymentEventId: payout.economicEventId,
          expectedPaymentVersion: payout.version,
          amount: { currency: "XTS", minorUnits: "40" },
          payPeriodId: payScheduleId,
          idempotencyKey: randomUUID()
        });
        expect(await ownPayItem(configured.subject.sessionId, configured.employeeLocationId)).toMatchObject({
          earned: { currency: "XTS", minor_units: "101" },
          paid: { currency: "XTS", minor_units: "40" },
          due: { currency: "XTS", minor_units: "61" },
          monetary_precision: precision,
          payment_event_ids: [payout.economicEventId]
        });
      }
    }
  });

  it("rounds final OwnPay monetary amounts half-away-from-zero without per-segment truncation", async () => {
    const helper = await inspector.query<{
      belowHalf: string;
      positiveHalf: string;
      aboveHalf: string;
      negativeHalf: string;
      previousTruncation: string;
    }>(
      `SELECT bm.payroll_round_fractional_minor_units(100.005::numeric)::text AS "belowHalf",
              bm.payroll_round_fractional_minor_units(100.5::numeric)::text AS "positiveHalf",
              bm.payroll_round_fractional_minor_units(100.995::numeric)::text AS "aboveHalf",
              bm.payroll_round_fractional_minor_units((-100.5)::numeric)::text AS "negativeHalf",
              trunc(100.5::numeric)::text AS "previousTruncation"`
    );
    expect(helper.rows[0]).toMatchObject({
      belowHalf: "100",
      positiveHalf: "101",
      aboveHalf: "101",
      negativeHalf: "-101",
      previousTruncation: "100"
    });

    for (const [label, hourlyRate, expectedMinorUnits] of [
      ["below-half-100.005-minor-units", "3600.18", "100"],
      ["exact-half-100.5-minor-units", "3618.00", "101"],
      ["above-half-100.995-minor-units", "3635.82", "101"],
      ["large-exact-major-units", "4444444404.00", "123456789"]
    ] as const) {
      const { target, subject, employeeLocationId, week } = await configuredEmployeePay(`bm016-round-${label}`);
      await setEffectiveRate(pool, {
        sessionId: target.owner.sessionId,
        locationId: target.locationId,
        employeeLocationId,
        hourlyRate,
        currency: "USD",
        effectiveFrom: week.rateStart,
        effectiveUntil: null,
        calculationPolicyId: randomUUID(),
        idempotencyKey: randomUUID()
      });
      await approveWork(target, subject, employeeLocationId, week.oneSecondStart, week.oneSecondEnd);
      expect(await ownPayItem(subject.sessionId, employeeLocationId)).toMatchObject({
        earned: { currency: "USD", minor_units: expectedMinorUnits },
        paid: { currency: "USD", minor_units: "0" },
        due: { currency: "USD", minor_units: expectedMinorUnits },
        monetary_precision: 2,
        monetary_rounding_policy_id: "half_away_from_zero_v1"
      });
    }

    const aggregate = await configuredEmployeePay("bm016-round-aggregate");
    await setEffectiveRate(pool, {
      sessionId: aggregate.target.owner.sessionId,
      locationId: aggregate.target.locationId,
      employeeLocationId: aggregate.employeeLocationId,
      hourlyRate: "14.40",
      currency: "USD",
      effectiveFrom: aggregate.week.rateStart,
      effectiveUntil: null,
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    });
    await approveWork(aggregate.target, aggregate.subject, aggregate.employeeLocationId,
      aggregate.week.oneSecondStart, aggregate.week.oneSecondEnd, "First fractional payroll second");
    await approveWork(aggregate.target, aggregate.subject, aggregate.employeeLocationId,
      aggregate.week.oneSecondEnd, aggregate.week.twoSecondEnd, "Second fractional payroll second");
    expect(await ownPayItem(aggregate.subject.sessionId, aggregate.employeeLocationId)).toMatchObject({
      earned: { currency: "USD", minor_units: "1" },
      due: { currency: "USD", minor_units: "1" },
      worked_seconds: "2.000000"
    });

    const zeroPrecision = await configuredEmployeePay("bm016-round-jpy", { currency: "JPY", currencyPrecision: 0 });
    await setEffectiveRate(pool, {
      sessionId: zeroPrecision.target.owner.sessionId,
      locationId: zeroPrecision.target.locationId,
      employeeLocationId: zeroPrecision.employeeLocationId,
      hourlyRate: "5400.00",
      currency: "JPY",
      effectiveFrom: zeroPrecision.week.rateStart,
      effectiveUntil: null,
      calculationPolicyId: randomUUID(),
      idempotencyKey: randomUUID()
    });
    await approveWork(zeroPrecision.target, zeroPrecision.subject, zeroPrecision.employeeLocationId,
      zeroPrecision.week.oneSecondStart, zeroPrecision.week.oneSecondEnd);
    expect(await ownPayItem(zeroPrecision.subject.sessionId, zeroPrecision.employeeLocationId)).toMatchObject({
      earned: { currency: "JPY", minor_units: "2" },
      due: { currency: "JPY", minor_units: "2" },
      monetary_precision: 0
    });
  });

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
    expectSchema(before, validateOwnPayPage, "OwnPayPage before allocation");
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
      occurredAt: await currentTestInstant(),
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
    expectSchema(after, validateOwnPayPage, "OwnPayPage after allocation");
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
      occurredAt: await currentTestInstant(),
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
    expectSchema(repayment, validateMutationReceipt, "recordAdvanceRepayment response");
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
    }).then((receipt) => expectSchema(receipt, validateMutationReceipt, "reverseAdvanceRepayment response"));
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
    const repaymentHistory = await listAdvanceRepaymentHistory(pool, {
      sessionId: target.owner.sessionId,
      advanceId: approved.id
    });
    expect(repaymentHistory).not.toBeNull();
    expectSchema(repaymentHistory, validateRepaymentHistoryPage, "listAdvanceRepaymentHistory response");
    expect(repaymentHistory?.items).toHaveLength(1);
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
