import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, createDatabasePool, createScheduleVersion, createTenantFoundation, createTimeLog, databaseErrorConstraint,
  provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readPayPerson, readPayRangeQuote, readPaySettings, readTeamPay, recordPay,
  recordPayRange, savePaySettings, setPayRate, setPaySchedule
} from "@bm/database";

// Owner, 15 Dec 2026 (migration 267): pay for chosen dates that cross pay periods. An earlier payment on a period
// counts against its earliest days first (option A); one payout is split over the periods, earliest first.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", worker = "", outsiderSession = "";
const DAY = 86_400_000;
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const today = new Date().toISOString().slice(0, 10);
// The last Thursday (payday; weekly periods run Friday to Thursday) between 10 and 5 days ago.
const thursday = (() => { for (let n = 5; n <= 11; n++) { const d = addDays(today, -n); if (new Date(`${d}T12:00:00Z`).getUTCDay() === 4) return d; } return ""; })();
// Every day of period A and the chosen days of period B (thursday-6 .. thursday+4), whatever weekday the test runs on.
// It used to be the 13 days before today, which left the first days of period A out from Friday to Monday.
const days = Array.from({ length: 11 }, (_, i) => addDays(thursday, -6 + i));
const periodA = { from: addDays(thursday, -6), through: thursday }, periodB = { from: addDays(thursday, 1), through: addDays(thursday, 7) };
const range = { from: addDays(thursday, -3), through: addDays(thursday, 4) };

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function member(label: string, role: "employee" | "manager") {
  const user = await provisionIdentity(pool, { email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
  await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z' WHERE tenant_id=$1 AND id=$2", [tenant, membership]);
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: membership, locationId: location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { relation, membership, session: await session(user) };
}
async function evidence(): Promise<string> {
  const id = randomUUID(), client = await inspect.connect();
  try {
    await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_queue_executor"); await client.query("SET CONSTRAINTS ALL DEFERRED");
    await client.query(`INSERT INTO bm.evidence_objects (tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)
      VALUES ($1,$2,$3,'entry_attachment','manual_upload','operational','clean',1,$4)`, [tenant, id, location, ownerUser]);
    await client.query(`INSERT INTO bm.evidence_object_versions (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)
      VALUES ($1,$2,1,'slip.jpg','image/jpeg',32,$3,'local_private',$4,$5)`, [tenant, id, "d".repeat(64), `tenants/${tenant}/evidence/${id}/versions/1/original`, ownerUser]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  return id;
}
const failure = async (work: Promise<unknown>) => { try { await work; } catch (e) { return databaseErrorConstraint(e) ?? (e as { code?: string }).code; } return undefined; };
// Payroll tables force row security: read them as the executor with the tenant set, as the other pay tests do.
async function allocations() {
  const c = await inspect.connect();
  try {
    await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
    return (await c.query<{ period_end: string; amount: string }>(
      `SELECT p.period_end::text, a.amount_minor_units::text AS amount FROM bm.payroll_payment_allocations a
         JOIN bm.employee_location_paydays p ON p.tenant_id = a.tenant_id AND p.id = a.pay_period_id
        WHERE a.tenant_id = $1 AND a.employee_location_assignment_id = $2 AND a.status = 'active' ORDER BY a.recorded_at, p.period_end`, [tenant, worker])).rows;
  } finally { await c.query("ROLLBACK"); c.release(); }
}
const payDates = async (amount: string, key = randomUUID(), sessionId = ownerSession, photo?: string) => recordPayRange(pool, { sessionId, employeeLocationId: worker,
  from: range.from, through: range.through, amountMinor: amount, method: "Cash", checkNumber: null, evidenceIds: [photo ?? await evidence()], key });

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic pay for dates", legalEntityName: "Synthetic entity",
    locationName: "Synthetic dates station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `dates-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  worker = (await member("worker", "employee")).relation;
  outsiderSession = (await member("other", "employee")).session;
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Synthetic days", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: days.map((day) => ({ employeeLocationId: worker, localDate: day, localStartAt: `${day}T08:00:00`, localEndAt: `${day}T16:00:00`,
      resolvedStartAt: `${day}T08:00:00Z`, resolvedEndAt: `${day}T16:00:00Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false })) });
  const shifts = (await inspect.query<{ id: string; day: string }>(
    "SELECT id, local_assignment_date::text AS day FROM bm.shift_assignments WHERE employee_location_assignment_id=$1", [worker])).rows;
  for (const day of days) {
    await createTimeLog(pool, { sessionId: ownerSession, locationId: location, employeeLocationId: worker, shiftAssignmentId: shifts.find((s) => s.day === day)?.id ?? "",
      startsAt: `${day}T08:00:00Z`, endsAt: `${day}T16:00:00Z`, breaks: [], idempotencyKey: randomUUID() });
  }
  // $15 an hour, 8 hours a day: $120 a day. No overtime here, so each day earns the same.
  await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "15", effectiveFrom: addDays(today, -60) });
  const settings = await readPaySettings(pool, { sessionId: ownerSession, locationId: location });
  await savePaySettings(pool, { sessionId: ownerSession, locationId: location, overtimeEnabled: false, overtimeAfterHours: "40", overtimeMultiplier: "1.5",
    defaultFrequency: "weekly", defaultPayWeekday: 4, defaultAnchor: null, rateManagers: null, expectedVersion: settings.version });
  // Earlier, $400 was paid on the first period. It is not tied to days.
  await recordPay(pool, { sessionId: ownerSession, employeeLocationId: worker, from: periodA.from, through: periodA.through, amountMinor: "40000", method: "Cash",
    checkNumber: null, evidenceIds: [await evidence()], advanceId: null, advanceMinor: null, key: randomUUID() });
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("pay for chosen dates across pay periods", () => {
  it("splits what is due by pay period; an earlier payment counts against the earliest days first", async () => {
    expect(thursday).not.toBe("");
    const quote = await readPayRangeQuote(pool, { sessionId: ownerSession, employeeLocationId: worker, from: range.from, through: range.through });
    expect(quote.parts.map((part) => [part.period_start, part.period_end, part.from, part.through])).toEqual([
      [periodA.from, periodA.through, range.from, periodA.through], [periodB.from, periodB.through, periodB.from, range.through]]);
    // Period A: the chosen 4 days earned $480. The $400 paid first covers the 3 earlier days ($360) and $40 of the chosen ones.
    expect(quote.parts[0]).toMatchObject({ earned_minor: "48000", already_paid_minor: "4000", due_minor: "44000" });
    expect(quote.parts[1]).toMatchObject({ earned_minor: "48000", already_paid_minor: "0", due_minor: "48000" });
    expect(quote).toMatchObject({ due_minor: "92000", earned_minor: "96000", can_pay: true });
  });

  it("one payout is split over the periods, earliest first, and each period's still due goes down", async () => {
    const key = randomUUID(), photo = await evidence();
    const receipt = await payDates("50000", key, ownerSession, photo);
    expect(receipt.parts).toEqual([{ period_start: periodA.from, period_end: periodA.through, amount_minor: "44000" },
      { period_start: periodB.from, period_end: periodB.through, amount_minor: "6000" }]);
    // The same request again (a retry) does not pay twice; the same key with other details is refused.
    expect(await payDates("50000", key, ownerSession, photo)).toEqual(receipt);
    expect(await failure(payDates("50000", key))).toBe("operations_idempotency_conflict");
    expect((await allocations()).map((row) => [row.period_end, row.amount])).toEqual([[periodA.through, "40000"], [periodA.through, "44000"], [periodB.through, "6000"]]);
    const rows = (await readTeamPay(pool, { sessionId: ownerSession, locationId: location, mode: "current", from: thursday, through: thursday })).rows;
    expect(rows.find((row) => row.employee_location_id === worker)).toMatchObject({ period_start: periodA.from, paid_minor: "84000", due_minor: "0", status: "paid" });
    const after = await readPayRangeQuote(pool, { sessionId: ownerSession, employeeLocationId: worker, from: range.from, through: range.through });
    expect(after.parts.map((part) => part.due_minor)).toEqual(["0", "42000"]);
  });

  it("never pays more than is due for the dates, and only someone who may pay can", async () => {
    expect(await failure(payDates("42001"))).toBe("pay_more_than_due");
    expect(await failure(payDates("100", randomUUID(), outsiderSession))).toBe("BM404");
    await payDates("42000");
    expect((await readPayRangeQuote(pool, { sessionId: ownerSession, employeeLocationId: worker, from: range.from, through: range.through })).due_minor).toBe("0");
  });

  it("a person's pay shows the schedule in force and a saved change that is still waiting", async () => {
    // With no change waiting (the usual case) the person's pay still loads.
    const before = await readPayPerson(pool, { sessionId: ownerSession, employeeLocationId: worker, from: periodA.from, through: periodA.through });
    expect(before.schedule_now).toMatchObject({ frequency: "weekly", pay_weekday: 4 });
    expect(before.schedule_change).toBeNull();
    await setPaySchedule(pool, { sessionId: ownerSession, employeeLocationIds: [worker], frequency: "weekly", payWeekday: 1, anchor: null });
    const person = await readPayPerson(pool, { sessionId: ownerSession, employeeLocationId: worker, from: periodA.from, through: periodA.through });
    expect(person.schedule_now).toMatchObject({ frequency: "weekly", pay_weekday: 4 });
    expect(person.schedule_change?.frequency).toBe("weekly");
    expect(person.schedule_change?.pay_weekday).toBe(1);
    expect(person.schedule_change?.starts && person.schedule_change.starts > today).toBe(true);
  });
});
