import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, correctPayout, createDatabasePool, createOwnTimeLog, createPayout, createScheduleVersion, createTenantFoundation,
  databaseErrorConstraint, delegatePermission, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readPaySettings, readTeamPay,
  recordPay, recordPayFromOperations, readPayPeriodsForOperations, savePaySettings, setPayRate
} from "@bm/database";
import { clockedWhole } from "../support/own-clock.js";

// Audit FIN-A and FIN-B (migration 195; owner decisions 27 Nov 2026): employee pay is paid once, for a real pay period,
// from Team Pay or Operations through one command; a schedule change starts with the next pay period.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", workerSession = "", worker = "", managerSession = "", shiftDay = "";
const minute = 60_000, hour = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");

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
      VALUES ($1,$2,1,'slip.jpg','image/jpeg',32,$3,'local_private',$4,$5)`, [tenant, id, "c".repeat(64), `tenants/${tenant}/evidence/${id}/versions/1/original`, ownerUser]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  return id;
}

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic pay once", legalEntityName: "Synthetic entity",
    locationName: "Synthetic pay station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `pay-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  const employee = await member("worker", "employee"), manager = await member("manager", "manager");
  worker = employee.relation; workerSession = employee.session; managerSession = manager.session;
  await delegatePermission(pool, { tenantId: tenant, actorUserId: ownerUser, subjectMembershipId: manager.membership,
    grant: { locationId: location, feature: "operations", actions: ["view", "create"], fields: ["payroll", "operations.*"], canDelegate: false }, idempotencyKey: randomUUID() });
  await delegatePermission(pool, { tenantId: tenant, actorUserId: ownerUser, subjectMembershipId: manager.membership,
    grant: { locationId: location, feature: "evidence", actions: ["view", "create"], fields: ["evidence"], canDelegate: false }, idempotencyKey: randomUUID() });
  const start = Math.floor(Date.now() / minute) * minute - 30 * hour;
  shiftDay = iso(start).slice(0, 10);
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Synthetic pay", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: worker, localDate: shiftDay, localStartAt: iso(start).slice(0, 19), localEndAt: iso(start + 8 * hour).slice(0, 19),
      resolvedStartAt: iso(start), resolvedEndAt: iso(start + 8 * hour), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false }] });
  const shift = (await inspect.query<{ id: string }>("SELECT id FROM bm.shift_assignments WHERE employee_location_assignment_id=$1", [worker])).rows[0]?.id ?? "";
  await clockedWhole(inspect, shift);
  await createOwnTimeLog(pool, { sessionId: workerSession, employeeLocationId: worker, shiftAssignmentId: shift, startsAt: iso(start + 3 * minute),
    endsAt: iso(start + 8 * hour), breaks: [], idempotencyKey: randomUUID() });
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });


async function asExecutor<T extends Record<string, unknown>>(sql: string, values: unknown[]) {
  const c = await inspect.connect();
  try { await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]); const r = await c.query<T>(sql, values); await c.query("COMMIT"); return r.rows; }
  catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
}
const periodOf = async (d: string) => (await asExecutor<{ period_start: string; period_end: string }>(
  "SELECT period_start::text, period_end::text FROM bm.pay_period_of($1, $2, $3::date)", [tenant, worker, d]))[0];
const failure = async (work: Promise<unknown>) => { try { await work; } catch (e) { return databaseErrorConstraint(e) ?? (e as { code?: string }).code; } return undefined; };
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 24 * hour).toISOString().slice(0, 10);
const allocations = async () => Number((await asExecutor<{ n: string }>(
  "SELECT count(*) n FROM bm.payroll_payment_allocations WHERE tenant_id=$1 AND employee_location_assignment_id=$2 AND status='active'", [tenant, worker]))[0]?.n);

describe("employee pay is paid once, for a real pay period", () => {
  let period = { from: "", through: "" };
  const at = new Date().toISOString();
  const fromOperations = async (amount: string, key = randomUUID(), periodDate = period.from, photo?: string) => recordPayFromOperations(pool, {
    sessionId: managerSession, locationId: location, employeeLocationId: worker, periodDate, amountMinor: amount, method: "Cash", checkNumber: null,
    evidenceIds: [photo ?? await evidence()], occurredAt: at, notes: "Paid at the register", key });

  it("Operations lists the person's pay periods (dates only) once there is a schedule", async () => {
    await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "15", effectiveFrom: "2026-01-01" });
    expect(await failure(fromOperations("100", randomUUID(), shiftDay))).toBe("pay_needs_schedule");
    const settings = await readPaySettings(pool, { sessionId: ownerSession, locationId: location });
    await savePaySettings(pool, { sessionId: ownerSession, locationId: location, overtimeEnabled: false, overtimeAfterHours: "40", overtimeMultiplier: "1.5",
      defaultFrequency: "weekly", defaultPayWeekday: 4, defaultAnchor: null, rateManagers: null, expectedVersion: settings.version });
    const listed = await readPayPeriodsForOperations(pool, { sessionId: managerSession, locationId: location, employeeLocationId: worker });
    expect(listed.items).toHaveLength(5);
    expect(listed.items[0]?.current).toBe(true);
    expect(Object.keys(listed.items[0] ?? {}).sort()).toEqual(["current", "from", "through"]);
    const row = (await readTeamPay(pool, { sessionId: ownerSession, locationId: null, mode: "current", from: shiftDay, through: shiftDay })).rows.find(r => r.employee_location_id === worker);
    period = { from: row?.period_start ?? "", through: row?.period_end ?? "" };
    expect(listed.items.some(p => p.from === period.from && p.through === period.through)).toBe(true);
  });

  it("an Operations employee payment is put on the pay period in the same step, so Team Pay shows it paid", async () => {
    const key = randomUUID(), photo = await evidence();
    expect(await fromOperations("5000", key, period.from, photo)).toEqual({ status: "paid", period_start: period.from, period_end: period.through });
    // The same request again (a retry) does not pay twice.
    expect(await fromOperations("5000", key, period.from, photo)).toEqual({ status: "paid", period_start: period.from, period_end: period.through });
    expect(await allocations()).toBe(1);
    const row = (await readTeamPay(pool, { sessionId: ownerSession, locationId: null, mode: "current", from: shiftDay, through: shiftDay })).rows.find(r => r.employee_location_id === worker);
    expect(row).toMatchObject({ paid_minor: "5000", due_minor: "7000" });
  });

  it("neither screen can pay more than is due, and Team Pay accepts only a real pay period", async () => {
    expect(await failure(fromOperations("7001"))).toBe("pay_more_than_due");
    const team = (from: string, through: string, amount: string) => evidence().then(photo => recordPay(pool, { sessionId: managerSession, employeeLocationId: worker,
      from, through, amountMinor: amount, method: "Cash", checkNumber: null, evidenceIds: [photo], advanceId: null, advanceMinor: null, key: randomUUID() }));
    expect(await failure(team(addDays(period.from, 1), period.through, "100"))).toBe("pay_not_a_period");
    expect(await failure(team(addDays(period.from, -7), addDays(period.through, 7), "100"))).toBe("pay_not_a_period");
    await team(period.from, period.through, "7000");
    expect(await failure(fromOperations("1"))).toBe("pay_more_than_due");
    expect(await allocations()).toBe(2);
  });

  it("a schedule change starts the day after the current period ends; past periods stay as they were", async () => {
    const paid = await periodOf(shiftDay);
    const current = (await readPayPeriodsForOperations(pool, { sessionId: managerSession, locationId: location, employeeLocationId: worker })).items[0];
    const settings = await readPaySettings(pool, { sessionId: ownerSession, locationId: location });
    await savePaySettings(pool, { sessionId: ownerSession, locationId: location, overtimeEnabled: false, overtimeAfterHours: "40", overtimeMultiplier: "1.5",
      defaultFrequency: "weekly", defaultPayWeekday: 1, defaultAnchor: null, rateManagers: null, expectedVersion: settings.version });
    expect(await periodOf(shiftDay)).toEqual(paid);
    expect(await periodOf(current?.from ?? "")).toEqual({ period_start: current?.from, period_end: current?.through });
    const first = await periodOf(addDays(current?.through ?? "", 1));
    expect(first?.period_start).toBe(addDays(current?.through ?? "", 1));
    expect(new Date(`${first?.period_end}T00:00:00Z`).getUTCDay()).toBe(1);
    const after = await periodOf(addDays(first?.period_end ?? "", 1));
    expect(after).toEqual({ period_start: addDays(first?.period_end ?? "", 1), period_end: addDays(first?.period_end ?? "", 7) });
  });

  it("refuses a payment into a period that overlaps one already paid (a change made before this rule)", async () => {
    await asExecutor("DELETE FROM bm.pay_schedule_history WHERE tenant_id=$1 AND employee_location_assignment_id=$2", [tenant, worker]);
    const moved = await periodOf(shiftDay);
    expect(moved).not.toEqual({ period_start: period.from, period_end: period.through });
    expect(await failure(fromOperations("100", randomUUID(), moved?.period_start))).toBe("pay_period_overlaps_paid");
  });

  it("a correction cannot turn a payout into an employee payment", async () => {
    const photo = await evidence();
    const created = await createPayout(pool, { sessionId: ownerSession, locationId: location, occurredAt: new Date().toISOString(), method: "Cash",
      purpose: "Owner Expense", amount: { currency: "USD", minorUnits: "500" }, evidenceIds: [photo], notes: "Supplies", idempotencyKey: randomUUID() });
    expect(await failure(correctPayout(pool, { sessionId: ownerSession, locationId: location, recordId: created.id, expectedVersion: created.version,
      occurredAt: new Date().toISOString(), notes: "Supplies", evidenceIds: [photo], method: "Cash", purpose: "Payroll", paySubjectId: worker,
      amount: { currency: "USD", minorUnits: "500" }, idempotencyKey: randomUUID() }))).toBe("payroll_needs_pay_period");
  });
});
