import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, closeMonthAgain, delegatePermission, inviteAccountant, redeemEnrollmentInvitation, createDatabasePool, createScheduleVersion, createTenantFoundation, createTimeLog,
  provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readPaySettings, reopenMonth as reopenMonthNow, savePaySettings, setPayRate, startMonthClosing
} from "@bm/database";
import { keepClosedMonthCopies } from "./month-copy-worker";
// Migration 209: the closed version is kept before a reopening; run the month-copy worker first, as the app does.
const reopenMonth = async (...args: Parameters<typeof reopenMonthNow>) => { await keepClosedMonthCopies(copyWorker); return reopenMonthNow(...args); };

// Post-#227 audit F03 (FIN-C, migration 208): pay is worked out over whole Monday-to-Sunday weeks, so a change on one
// day can change other days of its week, including days in a closed month. The week of Monday 26 Oct to Sunday 1 Nov
// 2026: 8 hours a day at $10, overtime over 40 hours at 1.5x. October's six days earn $480 + $40 = $520.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const copyWorker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", worker = "";
// Post-#240 audit CP01/CP04: a second person whose week has no Sunday log yet, a manager, and a pay accountant.
let second = "", secondShifts: { id: string; day: string }[] = [], managerUser = "", managerSession = "", accountantUser = "";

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
  return { relation, membership, user, session: await session(user) };
}
async function compute(from: string, through: string, rel = worker) {
  const c = await inspect.connect();
  try {
    await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
    return (await c.query<{ v: { overtime_seconds: string; earned_minor: string; paid_seconds: string; days: { date: string; overtime_seconds: string }[] } }>(
      "SELECT bm.pay_compute($1,$2,$3::date,$4::date) v", [tenant, rel, from, through])).rows[0]?.v;
  } finally { await c.query("ROLLBACK"); c.release(); }
}
const week = ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01"];

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic closed pay", legalEntityName: "Synthetic entity",
    locationName: "Synthetic closed pay station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `cmp-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  worker = (await member("worker", "employee")).relation;
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Synthetic week", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: week.map((day) => ({ employeeLocationId: worker, localDate: day, localStartAt: `${day}T08:00:00`, localEndAt: `${day}T16:00:00`,
      resolvedStartAt: `${day}T08:00:00Z`, resolvedEndAt: `${day}T16:00:00Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false })) });
  const shifts = (await inspect.query<{ id: string; day: string }>(
    "SELECT id, local_assignment_date::text AS day FROM bm.shift_assignments WHERE employee_location_assignment_id=$1", [worker])).rows;
  for (const day of week) {
    await createTimeLog(pool, { sessionId: ownerSession, locationId: location, employeeLocationId: worker, shiftAssignmentId: shifts.find((s) => s.day === day)?.id ?? "",
      startsAt: `${day}T08:00:00Z`, endsAt: `${day}T16:00:00Z`, breaks: [], idempotencyKey: randomUUID() });
  }
  await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "10", effectiveFrom: "2026-01-01" });
  // The second person worked Monday 26 to Saturday 31 October and is paid $20 from 1 November. No Sunday log yet, so
  // the November rate does not touch October: October earns $520.
  second = (await member("second", "employee")).relation;
  const manager = await member("manager", "manager");
  managerUser = manager.user; managerSession = manager.session;
  // Managers record time with operations create rights (as in bm015-manager-time-log-creation).
  await delegatePermission(pool, { tenantId: tenant, actorUserId: ownerUser, subjectMembershipId: manager.membership, idempotencyKey: randomUUID(),
    grant: { locationId: location, feature: "operations", actions: ["view", "create", "edit", "cancel"], fields: ["operations.*", "payroll"], canDelegate: false } });
  await delegatePermission(pool, { tenantId: tenant, actorUserId: ownerUser, subjectMembershipId: manager.membership, idempotencyKey: randomUUID(),
    grant: { locationId: location, feature: "schedules", actions: ["create"], fields: ["operations.*"], canDelegate: false } });
  const secondDraft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Second week", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: secondDraft.scheduleVersionId, expectedScheduleVersion: secondDraft.version, idempotencyKey: randomUUID(),
    assignments: week.map((day) => ({ employeeLocationId: second, localDate: day, localStartAt: `${day}T08:00:00`, localEndAt: `${day}T16:00:00`,
      resolvedStartAt: `${day}T08:00:00Z`, resolvedEndAt: `${day}T16:00:00Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false })) });
  secondShifts = (await inspect.query<{ id: string; day: string }>(
    "SELECT id, local_assignment_date::text AS day FROM bm.shift_assignments WHERE employee_location_assignment_id=$1", [second])).rows;
  for (const day of week.slice(0, 6)) {
    await createTimeLog(pool, { sessionId: ownerSession, locationId: location, employeeLocationId: second, shiftAssignmentId: secondShifts.find((s) => s.day === day)?.id ?? "",
      startsAt: `${day}T08:00:00Z`, endsAt: `${day}T16:00:00Z`, breaks: [], idempotencyKey: randomUUID() });
  }
  await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: second, hourlyRate: "10", effectiveFrom: "2026-01-01" });
  await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: second, hourlyRate: "20", effectiveFrom: "2026-11-01" });
  const to = `cmp-acct-${randomUUID()}@example.test`;
  const invited = await inviteAccountant(pool, { sessionId: ownerSession, email: to, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: [legalEntity], locations: [], areas: ["pay"], show_pay_rates: false, ends_on: null } });
  accountantUser = (await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [to])).rows[0]?.id ?? "";
  const accountantSession = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),NULL)`, [accountantSession, accountantUser, randomUUID().replaceAll("-", "")]);
  await redeemEnrollmentInvitation(pool, accountantSession, invited.secret, randomUUID());
  const settings = await readPaySettings(pool, { sessionId: ownerSession, locationId: location });
  await savePaySettings(pool, { sessionId: ownerSession, locationId: location, overtimeEnabled: true, overtimeAfterHours: "40", overtimeMultiplier: "1.5",
    defaultFrequency: "weekly", defaultPayWeekday: 7, defaultAnchor: null, rateManagers: null, expectedVersion: settings.version });
  await settingsSinceJanuary();
  // October is closed (it closed 36 hours after the month ended); November is open.
  await startMonthClosing(pool, ownerSession);
  await executor("UPDATE bm.month_close_settings SET starts_with = '2026-10-01', started_at = '2020-01-01' WHERE tenant_id = $1", [tenant]);
  // These tests were written while November 2026 was the open month. It closed for real at noon on 2 Dec 2026, so it is
  // reopened here (for 24 hours, managers too) to stand in for an open month; October's rules are what is under test.
  const novemberClosed = (await executor("SELECT bm.month_is_closed($1, $2, '2026-11-01') AS closed", [tenant, location]))[0]?.closed === true;
  if (novemberClosed) await reopenMonth(pool, { sessionId: ownerSession, locationId: location, month: "2026-11-01", reason: "Stands in for the open month", managersMayFix: true });
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), copyWorker.end()]); });

// Settings now start on the day they're saved (migration 202, FIN-C); these tests want them in force since January.
async function executor(sql: string, values: unknown[]) {
  const c = await inspect.connect();
  try {
    await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
    const rows = (await c.query(sql, values)).rows; await c.query("COMMIT"); return rows;
  } catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
}
async function settingsSinceJanuary() {
  const c = await inspect.connect();
  try {
    await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
    await c.query(`UPDATE bm.pay_policy_history SET effective_from = '2026-01-01' WHERE tenant_id = $1 AND location_id = $2
      AND effective_from = (SELECT max(effective_from) FROM bm.pay_policy_history WHERE tenant_id = $1 AND location_id = $2)`, [tenant, location]);
    await c.query("COMMIT");
  } finally { c.release(); }
}

describe("a change cannot silently change a closed month's pay (migration 208)", () => {
  it("October earns $520 for 26-31 Oct", async () => {
    expect((await compute("2026-10-26", "2026-10-31"))?.earned_minor).toBe("52000");
  });
  it("refuses a November rate that would change closed October through the shared week", async () => {
    await expect(setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "20", effectiveFrom: "2026-11-01" }))
      .rejects.toMatchObject({ constraint: "pay_closed_month_effect" });
    expect((await compute("2026-10-26", "2026-10-31"))?.earned_minor).toBe("52000");
    expect(await executor("SELECT count(*)::int AS n FROM bm.pay_rates WHERE tenant_id = $1 AND employee_location_assignment_id = $2 AND effective_from = '2026-11-01'", [tenant, worker])).toEqual([{ n: 0 }]);
  });
  it("allows a rate from the next Monday, which shares no week with October", async () => {
    await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "12", effectiveFrom: "2026-11-02" });
    expect((await compute("2026-10-26", "2026-10-31"))?.earned_minor).toBe("52000");
  });
  it("allows a pay settings change made today, which does not reach October's week", async () => {
    const settings = await readPaySettings(pool, { sessionId: ownerSession, locationId: location });
    await savePaySettings(pool, { sessionId: ownerSession, locationId: location, overtimeEnabled: true, overtimeAfterHours: "40", overtimeMultiplier: "2",
      defaultFrequency: "weekly", defaultPayWeekday: 7, defaultAnchor: null, rateManagers: null, expectedVersion: settings.version });
    expect((await compute("2026-10-26", "2026-10-31"))?.earned_minor).toBe("52000");
  });
  it("refuses moving the policy back into October's week, and logs the effect once October is reopened", async () => {
    await expect(executor("UPDATE bm.pay_policy_history SET effective_from = '2026-10-26' WHERE tenant_id = $1 AND location_id = $2 AND overtime_multiplier = 2",
      [tenant, location])).rejects.toMatchObject({ constraint: "pay_closed_month_effect" });
    const opened = await reopenMonth(pool, { sessionId: ownerSession, locationId: location, month: "2026-10-01", reason: "Rate from 1 Nov", managersMayFix: false });
    try {
      await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "20", effectiveFrom: "2026-11-01" });
      // The weekly weighted rate rises to $11.428571: October's six days are now $525.71, logged in October's changes.
      expect((await compute("2026-10-26", "2026-10-31"))?.earned_minor).toBe("52571");
      const logged = await executor(`SELECT area, record_type, to_char(month, 'YYYY-MM-DD') AS month, before->>'earned_minor' AS before, after->>'earned_minor' AS after
        FROM bm.closed_month_changes WHERE tenant_id = $1 AND record_type = 'pay_effect' AND month = '2026-10-01'`, [tenant]);
      expect(logged).toEqual([{ area: "pay", record_type: "pay_effect", month: "2026-10-01", before: "52000", after: "52571" }]);
    } finally {
      await closeMonthAgain(pool, ownerSession, opened.reopened[0]?.id ?? "");
    }
    // Closed again: the next change that would move October is refused again.
    await expect(setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "25", effectiveFrom: "2026-11-01" }))
      .rejects.toMatchObject({ constraint: "pay_closed_month_effect" });
  });
});

// Post-#240 audit CP01/CP04 (migration 216). The normal time-log command writes the log head before its revision, so
// the guard has to see the revision itself; a dependent month reopened for the owner only stays closed to managers; and
// a logged effect names the person who made the change and tells the month's accountants.
describe("closed-month pay: every writer, the reopening's own rule, and who made the change", () => {
  const sunday = () => ({ sessionId: ownerSession, locationId: location, employeeLocationId: second, shiftAssignmentId: secondShifts.find((s) => s.day === "2026-11-01")?.id ?? "",
    startsAt: "2026-11-01T08:00:00Z", endsAt: "2026-11-01T16:00:00Z", breaks: [], idempotencyKey: randomUUID() });
  const sundayLogs = async () => (await executor(`SELECT count(*)::int AS n FROM bm.time_logs g JOIN bm.time_log_revisions v ON v.tenant_id = g.tenant_id AND v.id = g.current_revision_id
    WHERE g.tenant_id = $1 AND g.employee_location_assignment_id = $2 AND v.starts_at = '2026-11-01T08:00:00Z' AND g.current_state = 'active'`, [tenant, second]))[0];

  it("the second person's October earns $520 before the Sunday log", async () => {
    expect((await compute("2026-10-26", "2026-10-31", second))?.earned_minor).toBe("52000");
  });
  it("refuses a new Sunday log that would change closed October through the $20 rate (the audit's case)", async () => {
    await expect(createTimeLog(pool, sunday())).rejects.toMatchObject({ constraint: "pay_closed_month_effect" });
    expect((await compute("2026-10-26", "2026-10-31", second))?.earned_minor).toBe("52000");
    expect(await sundayLogs()).toEqual({ n: 0 });
  });
  it("refuses a manager's change that reaches an October reopened for the owner only", async () => {
    const opened = await reopenMonth(pool, { sessionId: ownerSession, locationId: location, month: "2026-10-01", reason: "Owner fix only", managersMayFix: false });
    try {
      await expect(createTimeLog(pool, { ...sunday(), sessionId: managerSession })).rejects.toMatchObject({ constraint: "pay_closed_month_effect" });
      expect(await sundayLogs()).toEqual({ n: 0 });
    } finally { await closeMonthAgain(pool, ownerSession, opened.reopened[0]?.id ?? ""); }
  });
  it("lets a manager make it while October is reopened for managers, logged with the manager's name and sent to the accountant", async () => {
    const opened = await reopenMonth(pool, { sessionId: ownerSession, locationId: location, month: "2026-10-01", reason: "Managers may fix", managersMayFix: true });
    const reopening = opened.reopened[0]?.id ?? "";
    try {
      await createTimeLog(pool, { ...sunday(), sessionId: managerSession });
      expect((await compute("2026-10-26", "2026-10-31", second))?.earned_minor).toBe("52571");
      expect(await executor(`SELECT actor_id::text AS actor, before->>'earned_minor' AS before, after->>'earned_minor' AS after FROM bm.closed_month_changes
        WHERE tenant_id = $1 AND reopening_id = $2 AND record_type = 'pay_effect'`, [tenant, reopening])).toEqual([{ actor: managerUser, before: "52000", after: "52571" }]);
      expect(await executor(`SELECT count(*)::int AS n FROM bm.accountant_mail_queue q JOIN bm.accountant_access a ON a.tenant_id = q.tenant_id AND a.id = q.access_id
        WHERE q.tenant_id = $1 AND q.reopening_id = $2 AND a.user_id = $3`, [tenant, reopening, accountantUser])).toEqual([{ n: 1 }]);
    } finally { await closeMonthAgain(pool, ownerSession, reopening); }
  });
  it("the owner's earlier logged effect also names the owner", async () => {
    const owners = await executor(`SELECT DISTINCT actor_id::text AS actor FROM bm.closed_month_changes x JOIN bm.month_reopenings r ON r.tenant_id = x.tenant_id AND r.id = x.reopening_id
      WHERE x.tenant_id = $1 AND x.record_type = 'pay_effect' AND r.managers_may_fix = false`, [tenant]);
    expect(owners).toEqual([{ actor: ownerUser }]);
  });
  it("a change still in flight when the month is closed again is checked against the closed month at commit", async () => {
    const opened = await reopenMonth(pool, { sessionId: ownerSession, locationId: location, month: "2026-10-01", reason: "Race", managersMayFix: false });
    const c = await inspect.connect();
    try {
      await c.query("BEGIN");
      // The owner adds a $15 rate from Saturday 31 October while October is still reopened.
      await c.query(`INSERT INTO bm.pay_rates (tenant_id, id, location_id, employee_location_assignment_id, hourly_rate, effective_from, created_by)
        VALUES ($1, gen_random_uuid(), $2, $3, 15, '2026-10-31', $4)`, [tenant, location, second, ownerUser]);
      await closeMonthAgain(pool, ownerSession, opened.reopened[0]?.id ?? "");
      await expect(c.query("COMMIT")).rejects.toMatchObject({ constraint: "pay_closed_month_effect" });
    } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
    expect((await compute("2026-10-26", "2026-10-31", second))?.earned_minor).toBe("52571");
  });
});
