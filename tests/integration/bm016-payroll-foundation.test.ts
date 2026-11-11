import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Ajv2020 from "../../packages/contracts/node_modules/ajv/dist/2020.js";
import addFormats from "../../packages/contracts/node_modules/ajv-formats/dist/index.js";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  allocateRecordedPayment,
  assignLocation,
  createDatabasePool,
  createManagerAdvance,
  createPayout,
  createTenantFoundation,
  decideEmployeeAdvance,
  getAuthorizedAdvance,
  getOwnPay,
  listAdvanceRepaymentHistory,
  listAuthorizedAdvances,
  listOwnAdvances,
  listTeamPay,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  recordAdvanceRepayment,
  requestOwnAdvance,
  reverseAdvanceRepayment,
  reviewUnscheduledWork,
  setEffectiveRate,
  setPayday,
  submitUnscheduledWork,
  withApplicationTransaction,
  type DatabasePool
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) {
  throw new Error("BM-016 integration tests require isolated test database URLs.");
}

const currentPool = createDatabasePool(runtimeUrl);
let pool = currentPool;
const currentInspector = createDatabasePool(migrationUrl);
let inspector = currentInspector;
import { migrationFixture } from '../support/settings-migration-fixture.js';
beforeEach(async context => {
 pool=currentPool;inspector=currentInspector;
 if (/honors configured currency precision|rounds precision|rounds final OwnPay/.test(context.task.name)) {
  // Historical arithmetic coverage; unsupported runtime configuration rejects at 079.
  const legacy=await migrationFixture('079_bm025_supported_currency_precision.sql');
  expect(legacy.run().status).toBe(0);pool=legacy.runtime;inspector=legacy.owner;
 }
});
const schemaPath = resolve(process.cwd(), "docs/m0/contracts/schemas.json");
const schemaDocument = JSON.parse(readFileSync(schemaPath, "utf8")) as unknown;
const schemaUri = pathToFileURL(schemaPath).href;
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, strictTypes: false });
addFormats(ajv);
ajv.addSchema(schemaDocument, schemaUri);
const validateOwnPayPage = ajv.compile({ $ref: `${schemaUri}#/$defs/OwnPayPage` });
const validateTeamPay = ajv.compile({ $ref: `${schemaUri}#/$defs/TeamPay` });
const validateAdvance = ajv.compile({ $ref: `${schemaUri}#/$defs/Advance` });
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

function publicAdvance(value: Record<string, unknown>): Record<string, unknown> {
  const serialized: Record<string, unknown> = {
    id: value.id,
    version: value.version,
    subject_membership_id: value.subject_membership_id,
    source: value.source,
    amount: value.amount,
    state: value.state,
    payment_event_id: value.payment_event_id,
    payment_event_ids: value.payment_event_ids,
    location_id: value.location_id,
    requested_date: value.requested_date,
    created_at: value.created_at,
    requested_by: value.requested_by,
    payment_status: value.payment_status,
    employee_location_id: value.employee_location_id
  };
  if (typeof value.notes === "string") serialized.notes = value.notes;
  return serialized;
}

afterAll(async () => {
  await Promise.all([currentPool.end(), currentInspector.end()]);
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
    expect(requested).toMatchObject({
      source: "employee_request",
      amount: { currency: "USD", minor_units: "20000" },
      payment_event_id: null,
      payment_event_ids: [],
      requested_by: subject.userId
    });
    expectSchema(publicAdvance(requested as unknown as Record<string, unknown>), validateAdvance, "employee Advance response");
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
      payment_event_id: payout.economicEventId,
      payment_event_ids: [payout.economicEventId],
      disbursed_amount: { currency: "USD", minor_units: "10000" },
      outstanding_amount: { currency: "USD", minor_units: "10000" },
      undisbursed_amount: { currency: "USD", minor_units: "10000" }
    });
    const secondPayout = await createPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      occurredAt: await currentTestInstant(),
      method: "Cash",
      purpose: "Payroll",
      amount: { currency: "USD", minorUnits: "10000" },
      paySubjectId: employeeLocationId,
      idempotencyKey: randomUUID()
    });
    if (!("economicEventId" in secondPayout) || secondPayout.economicEventId === null) throw new Error("Missing second payment event id.");
    await allocateRecordedPayment(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      paymentEventId: secondPayout.economicEventId,
      expectedPaymentVersion: secondPayout.version,
      amount: { currency: "USD", minorUnits: "10000" },
      advanceId: approved.id,
      idempotencyKey: randomUUID()
    });
    const fullyDisbursed = await getAuthorizedAdvance(pool, {
      sessionId: target.owner.sessionId,
      advanceId: approved.id
    });
    expect(fullyDisbursed).toMatchObject({
      payment_status: "recorded",
      payment_event_id: null,
      disbursed_amount: { currency: "USD", minor_units: "20000" },
      outstanding_amount: { currency: "USD", minor_units: "20000" },
      undisbursed_amount: { currency: "USD", minor_units: "0" }
    });
    expect(new Set(fullyDisbursed?.payment_event_ids)).toEqual(new Set([payout.economicEventId, secondPayout.economicEventId]));
    expectSchema(publicAdvance(fullyDisbursed as unknown as Record<string, unknown>), validateAdvance, "multi-payout Advance response");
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
      amount: { currency: "USD", minorUnits: "15000" },
      actualRepaymentAt: "2026-09-23T18:00:00Z",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ conflictKind: "STATE_CONFLICT" });
    expect(await getAuthorizedAdvance(pool, {
      sessionId: target.owner.sessionId,
      advanceId: approved.id
    })).toMatchObject({
      net_repaid_amount: { currency: "USD", minor_units: "6000" },
      outstanding_amount: { currency: "USD", minor_units: "14000" }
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
      outstanding_amount: { currency: "USD", minor_units: "20000" }
    });
    const repaymentHistory = await listAdvanceRepaymentHistory(pool, {
      sessionId: target.owner.sessionId,
      advanceId: approved.id
    });
    expect(repaymentHistory).not.toBeNull();
    expectSchema(repaymentHistory, validateRepaymentHistoryPage, "listAdvanceRepaymentHistory response");
    expect(repaymentHistory?.items).toHaveLength(1);
  });

  it("team pay gives owners the same per-person figures as own pay, without rates, and nobody else", async () => {
    const target = await fixture("bm016-team-pay");
    const subject = await employee(target, "bm016-team-pay-employee");
    const unconfigured = await employee(target, "bm016-team-pay-unconfigured");
    const employeeLocationId = requireEmployeeLocationId(subject);
    const week = await currentWeekTimes(inspector);
    await setEffectiveRate(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId, employeeLocationId,
      hourlyRate: "10.00", currency: "USD", effectiveFrom: week.rateStart, effectiveUntil: null,
      calculationPolicyId: randomUUID(), idempotencyKey: randomUUID()
    });
    await setPayday(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId, employeeLocationId,
      periodStart: week.periodStart, periodEnd: week.periodEnd, payDate: week.payDate,
      workweekPolicyId: null, scheduleLabel: "Weekly", idempotencyKey: randomUUID()
    });
    await approveWork(target, subject, employeeLocationId, week.logStart, week.logEnd);
    const own = await ownPayItem(subject.sessionId, employeeLocationId);
    const payout = await createPayout(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId, occurredAt: await currentTestInstant(),
      method: "Cash", purpose: "Payroll", amount: { currency: "USD", minorUnits: "2500" },
      paySubjectId: employeeLocationId, idempotencyKey: randomUUID()
    });
    if (!("economicEventId" in payout) || payout.economicEventId === null) throw new Error("Payroll payout did not expose an economic event id.");
    await allocateRecordedPayment(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId, employeeLocationId,
      paymentEventId: payout.economicEventId, expectedPaymentVersion: payout.version,
      amount: { currency: "USD", minorUnits: "2500" }, payPeriodId: String(own.pay_schedule_id), idempotencyKey: randomUUID()
    });

    const page = await listTeamPay(pool, { sessionId: target.owner.sessionId, locationId: target.locationId, limit: 50 });
    if (page === null) throw new Error("The owner was refused team pay.");
    const ownAfter = await ownPayItem(subject.sessionId, employeeLocationId);
    for (const entry of page.items) expectSchema(entry, validateTeamPay, "TeamPay item");
    const item = page.items.find(entry => entry.employee_location_id === employeeLocationId);
    expect(item).toMatchObject({
      employee_label: "Synthetic bm016-team-pay-employee",
      status: "estimated",
      earned: { currency: "USD", minor_units: "4000" },
      paid: { currency: "USD", minor_units: "2500" },
      due: { currency: "USD", minor_units: "1500" },
      worked_seconds: ownAfter.worked_seconds,
      period_start: ownAfter.period_start,
      next_pay_date: ownAfter.next_pay_date,
      calculation_version: ownAfter.calculation_version,
      pending_exception_count: 0
    });
    expect(item?.earned).toEqual(ownAfter.earned);
    expect(item?.due).toEqual(ownAfter.due);
    expect(item).not.toHaveProperty("rates");
    expect(item).not.toHaveProperty("earning_segments");
    const missing = page.items.find(entry => entry.employee_location_id === requireEmployeeLocationId(unconfigured));
    expect(missing).toMatchObject({ status: "configuration_required", earned: null, due: null, paid: { minor_units: "0" } });
    expect(page.next_after).toBeNull();

    const first = await listTeamPay(pool, { sessionId: target.owner.sessionId, locationId: target.locationId, limit: 1 });
    expect(first?.items).toHaveLength(1);
    expect(first?.next_after).toBe(first?.items[0]?.employee_location_id);
    const second = await listTeamPay(pool, { sessionId: target.owner.sessionId, locationId: target.locationId, limit: 1,
      afterEmployeeLocationId: String(first?.next_after) });
    expect(second?.items.map(entry => entry.employee_location_id)).not.toContain(first?.items[0]?.employee_location_id);

    // Employees, managers without Payroll access and other locations get nothing.
    expect(await listTeamPay(pool, { sessionId: subject.sessionId, locationId: target.locationId })).toBeNull();
    const managerUserId = await identity("bm016-team-pay-manager");
    const managerMembershipId = await addTenantMembership(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId,
      subjectUserId: managerUserId, role: "manager", idempotencyKey: randomUUID() });
    await assignLocation(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, membershipId: managerMembershipId,
      locationId: target.locationId, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    expect(await listTeamPay(pool, { sessionId: await session(managerUserId, target.tenantId), locationId: target.locationId })).toBeNull();
    expect(await listTeamPay(pool, { sessionId: target.owner.sessionId, locationId: randomUUID() })).toBeNull();
    const elsewhere = await fixture("bm016-team-pay-elsewhere");
    expect(await listTeamPay(pool, { sessionId: elsewhere.owner.sessionId, locationId: target.locationId })).toBeNull();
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

  it("creates manager-recorded advances from contracted input and preserves derived date on replay", async () => {
    const target = await fixture("bm016-manager-advance");
    const subject = await employee(target, "bm016-manager-advance-employee");
    const employeeLocationId = requireEmployeeLocationId(subject);
    const key = randomUUID();
    const created = await createManagerAdvance(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      amount: { currency: "USD", minorUnits: "7500" },
      idempotencyKey: key
    });
    expect(created).toMatchObject({
      source: "manager_recorded",
      state: "approved",
      amount: { currency: "USD", minor_units: "7500" },
      requested_amount: { currency: "USD", minor_units: "7500" },
      approved_amount: { currency: "USD", minor_units: "7500" },
      payment_status: "unpaid",
      payment_event_id: null,
      payment_event_ids: [],
      requested_by: target.owner.userId,
      employee_location_id: employeeLocationId
    });
    expectSchema(publicAdvance(created as unknown as Record<string, unknown>), validateAdvance, "manager Advance response");
    await inspector.query("BEGIN");
    try {
      await inspector.query("SET LOCAL ROLE bm_queue_executor");
      await inspector.query("SELECT set_config('app.tenant_id',$1,true)", [target.tenantId]);
      const internal = await inspector.query<{ source: string; requestedBy: string }>(
        `SELECT source,
                requested_by_actor_id::text AS "requestedBy"
           FROM bm.payroll_advances
          WHERE tenant_id=$1::uuid AND id=$2`,
        [target.tenantId, created.id]
      );
      expect(internal.rows[0]).toEqual({
        source: "manager_created",
        requestedBy: target.owner.userId
      });
    } finally {
      await inspector.query("ROLLBACK");
    }
    const replayed = await createManagerAdvance(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      amount: { currency: "USD", minorUnits: "7500" },
      idempotencyKey: key
    });
    expect(replayed).toEqual(created);
    expect(replayed.requested_date).toBe(created.requested_date);
  });

  it("replays pre-043 manager-created idempotency entries through the contracted input", async () => {
    const target = await fixture("bm016-manager-advance-pre043");
    const subject = await employee(target, "bm016-manager-advance-pre043-employee");
    const employeeLocationId = requireEmployeeLocationId(subject);
    const key = randomUUID();
    const advanceId = randomUUID();
    await inspector.query("BEGIN");
    try {
      await inspector.query("SET LOCAL ROLE bm_queue_executor");
      await inspector.query("SELECT set_config('app.tenant_id',$1,true)", [target.tenantId]);
      await inspector.query(
        `INSERT INTO bm.payroll_advances
           (tenant_id,id,location_id,employee_location_assignment_id,subject_membership_id,source,state,
            requested_amount_minor_units,approved_amount_minor_units,currency,requested_date,requested_by_actor_id,
            decided_by_actor_id,decided_at,version,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,'manager_created','approved',
                 9100,9100,'USD','2026-09-20',$6,$6,'2026-09-20T16:00:00Z',
                 1,'2026-09-20T16:00:00Z','2026-09-20T16:00:00Z')`,
        [target.tenantId, advanceId, target.locationId, employeeLocationId, subject.membershipId, target.owner.userId]
      );
      await inspector.query(
        `INSERT INTO bm.payroll_advance_revisions
           (tenant_id,id,advance_id,version,actor_user_id,actor_kind,action,saved_at)
         VALUES ($1,$2,$3,1,$4,'user','manager_created','2026-09-20T16:00:00Z')`,
        [target.tenantId, randomUUID(), advanceId, target.owner.userId]
      );
      await inspector.query(
        `INSERT INTO bm.idempotency_records
           (tenant_id,actor_id,operation,idempotency_key,request_hash,status,response,completed_at)
         VALUES ($1,$2,'payroll.advance.manager_create',$3,
                 bm.operations_command_hash(jsonb_build_object(
                   'location_id',$4::uuid,
                   'employee_location_id',$5::uuid,
                   'amount_minor_units','9100',
                   'currency','USD',
                   'requested_date','2026-09-20'::date
                 )),
                 'completed',jsonb_build_object('advanceId',$6::uuid),'2026-09-20T16:00:00Z')`,
        [target.tenantId, target.owner.userId, key, target.locationId, employeeLocationId, advanceId]
      );
      await inspector.query("COMMIT");
    } catch (error) {
      await inspector.query("ROLLBACK").catch(() => undefined);
      throw error;
    }

    const replayed = await createManagerAdvance(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      employeeLocationId,
      amount: { currency: "USD", minorUnits: "9100" },
      idempotencyKey: key
    });
    expect(replayed).toMatchObject({
      id: advanceId,
      source: "manager_recorded",
      state: "approved",
      amount: { currency: "USD", minor_units: "9100" },
      requested_by: target.owner.userId,
      requested_date: "2026-09-20",
      payment_event_id: null,
      payment_event_ids: []
    });
    expectSchema(publicAdvance(replayed as unknown as Record<string, unknown>), validateAdvance, "pre-043 replay Advance response");
  });

  it("Phase 1c: the owner's Reverse cancels an approved advance; a pay rate has no undo path", async () => {
    const target = await fixture("bm016-owner-reverse");
    const subject = await employee(target, "bm016-owner-reverse-employee");
    const employeeLocationId = requireEmployeeLocationId(subject);
    const advance = await createManagerAdvance(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId, employeeLocationId,
      amount: { currency: "USD", minorUnits: "7500" }, idempotencyKey: randomUUID()
    });
    const rate = await setEffectiveRate(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId, employeeLocationId, hourlyRate: "15",
      currency: "USD", effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null, idempotencyKey: randomUUID()
    });
    await inspector.query(
      `INSERT INTO bm.owner_confirmations (tenant_id, location_id, kind, target_type, target_id, actor_membership_id)
       VALUES ($1,$2,'own_advance','payroll_advance',$3,$4), ($1,$2,'own_pay_rate','employee_rate',$5,$4)`,
      [target.tenantId, target.locationId, advance.id, subject.membershipId, rate.id]);
    const queued = await inspector.query<{ id: string; kind: string }>(
      "SELECT id::text, kind FROM bm.owner_confirmations WHERE tenant_id=$1", [target.tenantId]);
    const idOf = (kind: string) => String(queued.rows.find((row) => row.kind === kind)?.id);
    const reverse = (id: string) => withApplicationTransaction(pool, (app) =>
      app.query("SELECT bm.reverse_owner_confirmation($1,$2,$3)", [target.owner.sessionId, id, "Undo for test"]));

    await expect(reverse(idOf("own_pay_rate"))).rejects.toMatchObject({ code: "BM409" });
    await reverse(idOf("own_advance"));
    await inspector.query("BEGIN");
    try {
      await inspector.query("SET LOCAL ROLE bm_queue_executor");
      await inspector.query("SELECT set_config('app.tenant_id',$1,true)", [target.tenantId]);
      const advanceState = await inspector.query<{ state: string; approved: string | null }>(
        "SELECT state, approved_amount_minor_units::text AS approved FROM bm.payroll_advances WHERE tenant_id=$1 AND id=$2", [target.tenantId, advance.id]);
      expect(advanceState.rows[0]).toEqual({ state: "cancelled", approved: null });
    } finally { await inspector.query("ROLLBACK"); }
    const week = await currentWeekTimes(inspector);
    const hours = await submitUnscheduledWork(pool, {
      sessionId: subject.sessionId, employeeLocationId, startsAt: week.oneSecondStart, endsAt: week.oneSecondEnd,
      breaks: [], reason: "Forgot to record shift", idempotencyKey: randomUUID()
    });
    await reviewUnscheduledWork(pool, {
      sessionId: target.owner.sessionId, exceptionId: hours.id, expectedVersion: hours.version,
      decision: "approve", idempotencyKey: randomUUID()
    });
    await inspector.query(
      `INSERT INTO bm.owner_confirmations (tenant_id, location_id, kind, target_type, target_id, actor_membership_id)
       VALUES ($1,$2,'own_unscheduled_hours','unscheduled_work',$3,$4)`,
      [target.tenantId, target.locationId, hours.id, subject.membershipId]);
    const hoursItem = (await inspector.query<{ id: string }>(
      "SELECT id::text FROM bm.owner_confirmations WHERE tenant_id=$1 AND kind='own_unscheduled_hours'", [target.tenantId])).rows[0]?.id as string;
    await reverse(hoursItem);
    await inspector.query("BEGIN");
    try {
      await inspector.query("SET LOCAL ROLE bm_queue_executor");
      await inspector.query("SELECT set_config('app.tenant_id',$1,true)", [target.tenantId]);
      const work = await inspector.query<{ current_state: string }>(
        "SELECT current_state FROM bm.unscheduled_work WHERE tenant_id=$1 AND id=$2", [target.tenantId, hours.id]);
      expect(work.rows[0]?.current_state).toBe("cancelled");
    } finally { await inspector.query("ROLLBACK"); }
    const done = await inspector.query<{ kind: string; status: string }>(
      "SELECT kind, status FROM bm.owner_confirmations WHERE tenant_id=$1 ORDER BY kind", [target.tenantId]);
    expect(done.rows).toEqual([{ kind: "own_advance", status: "reversed" }, { kind: "own_pay_rate", status: "pending" },
      { kind: "own_unscheduled_hours", status: "reversed" }]);
  });
});
