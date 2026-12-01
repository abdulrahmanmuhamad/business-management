import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, closeMonthAgain, createDatabasePool, createScheduleVersion, createTenantFoundation, createTimeLog, delegatePermission,
  inviteAccountant, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readPaySettings, redeemEnrollmentInvitation, reopenMonth as reopenMonthNow,
  saveHoursSettings, savePaySettings, setPayRate, startMonthClosing
} from "@bm/database";
import { keepClosedMonthCopies } from "./month-copy-worker";

// Post-#252 audit CP01 (P1) and CP04 (migration 227). A settings change takes effect the day it is saved, and pay is
// worked out over whole Monday-to-Sunday weeks, so in the first days of a month a change saved today reaches the days
// of the closed month in the same week (the audit's case: saved 2 December, reaching 30 November). The normal Hours
// settings command did not name who made the change, and the closed-pay check let an unknown person through.
//
// The database clock cannot be frozen, so this file closes the month that contains today for its own tenant only
// (bm.month_closes_at answers "already closed" for this tenant and month; every other tenant and the real rule are
// untouched). That is the same position as 2 December afternoon: today's week reaches a closed month. The checks,
// commands, sessions and reopenings are the real ones.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const copyWorker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
const reopenMonth = async (...args: Parameters<typeof reopenMonthNow>) => { await keepClosedMonthCopies(copyWorker); return reopenMonthNow(...args); };
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
// A fixed UTC offset that puts the station at about 15:00 now, so this morning's shift is over whatever time CI runs.
// CSA_UTC_HOUR lets a run pick another station day (with the same real clock) to check the weekday cases.
const utcHour = Number(process.env.CSA_UTC_HOUR ?? new Date().getUTCHours()), offset = ((15 - utcHour + 36) % 24) - 12;
const timezone = offset === 0 ? "UTC" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
const today = new Date(Date.now() + offset * 3_600_000).toISOString().slice(0, 10), month = `${today.slice(0, 7)}-01`;
let ownerUser = "", ownerSession = "", managerUser = "", managerSession = "", partnerUser = "", partnerSession = "", rel = "", hoursVersion = 0, closesAt = "";

async function session(userId: string) {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function member(label: string, role: "employee" | "manager" | "partner") {
  const user = await provisionIdentity(pool, { email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
  await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z' WHERE tenant_id=$1 AND id=$2", [tenant, membership]);
  const relation = role === "partner" ? "" : await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: membership, locationId: location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { relation, membership, user, session: await session(user) };
}
async function executor<T = Record<string, unknown>>(sql: string, values: unknown[]) {
  const c = await inspect.connect();
  try {
    await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
    const rows = (await c.query(sql, values)).rows as T[]; await c.query("COMMIT"); return rows;
  } catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
}
const earned = async () => (await executor<{ v: string }>("SELECT bm.pay_compute($1,$2,$3::date,$3::date)->>'earned_minor' AS v", [tenant, rel, today]))[0]?.v;
const effects = async () => executor<{ actor_id: string | null; before: string; after: string }>(
  "SELECT actor_id, before->>'earned_minor' AS before, after->>'earned_minor' AS after FROM bm.closed_month_changes WHERE tenant_id = $1 AND record_type = 'pay_effect' ORDER BY changed_at, id", [tenant]);
const mail = async () => (await executor<{ n: number }>("SELECT count(*)::int AS n FROM bm.accountant_mail_queue WHERE tenant_id = $1", [tenant]))[0]?.n;
const tolerance = async () => (await executor<{ v: number }>("SELECT on_time_minutes AS v FROM bm.pay_policy_on($1,$2,$3::date)", [tenant, location, today]))[0]?.v;
async function hours(sessionId: string, onTime: number) {
  const saved = await saveHoursSettings(pool, { sessionId, locationId: location, onTimeMinutes: onTime, clockInReminderMinutes: 15, clockOutReminderMinutes: 10, expectedVersion: hoursVersion });
  hoursVersion = Number(saved.version);
  return saved;
}
async function refusedUnchanged(change: () => Promise<unknown>) {
  const [pay, logged, queued, policy] = [await earned(), (await effects()).length, await mail(), await tolerance()];
  await expect(change()).rejects.toMatchObject({ constraint: "pay_closed_month_effect" });
  expect([await earned(), (await effects()).length, await mail(), await tolerance()]).toEqual([pay, logged, queued, policy]);
}

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic settings actor", legalEntityName: "Synthetic entity",
    locationName: "Synthetic settings station", locationType: "gas_station", timezone, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `csa-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  rel = (await member("worker", "employee")).relation;
  const manager = await member("manager", "manager"); managerUser = manager.user; managerSession = manager.session;
  const partner = await member("partner", "partner"); partnerUser = partner.user; partnerSession = partner.session;
  // The manager may change this station's Hours settings (the normal command's own rule).
  await delegatePermission(pool, { tenantId: tenant, actorUserId: ownerUser, subjectMembershipId: manager.membership, idempotencyKey: randomUUID(),
    grant: { locationId: location, feature: "operations", actions: ["view", "manage_settings"], fields: ["operations.*"], canDelegate: false } });
  // Today: planned 08:00-14:00, clocked in at 08:05. With 10 minutes on-time tolerance the 5 minutes are paid.
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Today", idempotencyKey: randomUUID() });
  const at = (time: string) => new Date(new Date(`${today}T${time}Z`).getTime() - offset * 3_600_000).toISOString();
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: rel, localDate: today, localStartAt: `${today}T08:00:00`, localEndAt: `${today}T14:00:00`, resolvedStartAt: at("08:00:00"), resolvedEndAt: at("14:00:00"),
      startUtcOffsetSeconds: offset * 3600, endUtcOffsetSeconds: offset * 3600, responsibilities: ["operations"], overlapApproved: false }] });
  const shift = (await inspect.query<{ id: string }>("SELECT id FROM bm.shift_assignments WHERE tenant_id=$1 AND employee_location_assignment_id=$2", [tenant, rel])).rows[0]?.id ?? "";
  await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: rel, hourlyRate: "10", effectiveFrom: "2020-01-01" });
  await hours(ownerSession, 10);
  // The tolerance has applied since 2020 (settings otherwise start the day they are saved).
  await executor(`DELETE FROM bm.pay_policy_history WHERE tenant_id = $1 AND location_id = $2
    AND effective_from < (SELECT max(effective_from) FROM bm.pay_policy_history WHERE tenant_id = $1 AND location_id = $2)`, [tenant, location]);
  await executor("UPDATE bm.pay_policy_history SET effective_from = '2020-01-01' WHERE tenant_id = $1 AND location_id = $2", [tenant, location]);
  await createTimeLog(pool, { sessionId: ownerSession, locationId: location, employeeLocationId: rel, shiftAssignmentId: shift,
    startsAt: at("08:05:00"), endsAt: at("14:00:00"), breaks: [], idempotencyKey: randomUUID() });
  // A pay accountant for this station.
  const to = `csa-acct-${randomUUID()}@example.test`;
  const invited = await inviteAccountant(pool, { sessionId: ownerSession, email: to, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: [legalEntity], locations: [], areas: ["pay"], show_pay_rates: false, ends_on: null } });
  const accountant = (await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [to])).rows[0]?.id ?? "";
  const accountantSession = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),NULL)`, [accountantSession, accountant, randomUUID().replaceAll("-", "")]);
  await redeemEnrollmentInvitation(pool, accountantSession, invited.secret, randomUUID());
  // This month closes now, for this tenant only.
  await startMonthClosing(pool, ownerSession);
  await executor("UPDATE bm.month_close_settings SET starts_with = $2::date, started_at = '2020-01-01' WHERE tenant_id = $1", [tenant, month]);
  closesAt = (await inspect.query<{ d: string }>("SELECT pg_get_functiondef('bm.month_closes_at(uuid,uuid,date)'::regprocedure) AS d")).rows[0]?.d ?? "";
  await inspect.query(closesAt.replace(/\bAS \$function\$\n([\s\S]*?)\n\$function\$/u,
    `AS $function$\n  SELECT CASE WHEN t = '${tenant}' AND date_trunc('month', requested_month)::date = '${month}' THEN '-infinity'::timestamptz ELSE (\n$1\n) END\n$function$`));
}, 120_000);
afterAll(async () => {
  if (closesAt !== "") await inspect.query(closesAt);
  await Promise.all([pool.end(), inspect.end(), copyWorker.end()]);
});

describe("a settings change reaching a closed month needs someone the reopening allows (post-#252 audit CP01, CP04)", () => {
  it("today's shift earns 6 hours with 10 minutes on-time tolerance, and the month is closed", async () => {
    expect(await earned()).toBe("6000");
    expect((await executor<{ v: boolean }>("SELECT bm.month_is_closed($1,$2,$3::date) AS v", [tenant, location, month]))[0]?.v).toBe(true);
  });
  it("refuses the manager's Hours change while the month is closed", async () => {
    await refusedUnchanged(() => hours(managerSession, 0));
  });
  it("refuses the manager's Hours change while the month is reopened for owners only (the audit's case)", async () => {
    const opened = await reopenMonth(pool, { sessionId: ownerSession, locationId: location, month, reason: "Owner fixes", managersMayFix: false });
    try { await refusedUnchanged(() => hours(managerSession, 0)); }
    finally { await closeMonthAgain(pool, ownerSession, opened.reopened[0]?.id ?? ""); }
  });
  it("refuses a policy change that names nobody, through commit, even while the month is reopened", async () => {
    const opened = await reopenMonth(pool, { sessionId: ownerSession, locationId: location, month, reason: "Owner fixes", managersMayFix: false });
    try {
      await refusedUnchanged(() => executor(`SELECT bm.pay_policy_before($1,$2);
        UPDATE bm.location_hours_settings SET on_time_minutes = 0 WHERE tenant_id = $1 AND location_id = $2;
        SELECT bm.pay_policy_after($1,$2)`.replaceAll("$1", `'${tenant}'`).replaceAll("$2", `'${location}'`), []));
    } finally { await closeMonthAgain(pool, ownerSession, opened.reopened[0]?.id ?? ""); }
  });
  it("lets the manager change it while the month is reopened for managers, logged with the manager's name and sent to the pay accountant", async () => {
    const opened = await reopenMonth(pool, { sessionId: ownerSession, locationId: location, month, reason: "Manager fixes", managersMayFix: true });
    try {
      await hours(managerSession, 0);
      expect(await earned()).toBe("5917");
      expect((await effects()).at(-1)).toEqual({ actor_id: managerUser, before: "6000", after: "5917" });
      expect(await mail()).toBe(1);
    } finally { await closeMonthAgain(pool, ownerSession, opened.reopened[0]?.id ?? ""); }
  });
  it("lets the owner and a partner change it while the month is reopened for owners only, each named", async () => {
    const opened = await reopenMonth(pool, { sessionId: ownerSession, locationId: location, month, reason: "Owner fixes", managersMayFix: false });
    try {
      await hours(ownerSession, 10);
      expect((await effects()).at(-1)).toEqual({ actor_id: ownerUser, before: "5917", after: "6000" });
      await hours(partnerSession, 0);
      expect((await effects()).at(-1)).toEqual({ actor_id: partnerUser, before: "6000", after: "5917" });
      // Pay settings name the person too. Weekly overtime follows the policy in force on the week's Monday, so this
      // change moves today's pay only when today is that Monday; either way nothing is logged without a name.
      const settings = await readPaySettings(pool, { sessionId: ownerSession, locationId: location });
      const logged = (await effects()).length;
      await savePaySettings(pool, { sessionId: ownerSession, locationId: location, overtimeEnabled: true, overtimeAfterHours: "4", overtimeMultiplier: "1.5",
        defaultFrequency: "weekly", defaultPayWeekday: 7, defaultAnchor: null, rateManagers: null, expectedVersion: settings.version });
      const after = await effects();
      if (after.length > logged) expect(after.at(-1)).toMatchObject({ actor_id: ownerUser, before: "5917" });
    } finally { await closeMonthAgain(pool, ownerSession, opened.reopened[0]?.id ?? ""); }
    expect((await effects()).every((e) => e.actor_id !== null)).toBe(true);
  });
  it("lets an Hours change that does not move closed pay through, with nobody to check", async () => {
    // Reminders only: pay is unchanged, so nothing is checked or logged.
    const [pay, logged] = [await earned(), (await effects()).length];
    await saveHoursSettings(pool, { sessionId: managerSession, locationId: location, onTimeMinutes: await tolerance() ?? 0, clockInReminderMinutes: 20, clockOutReminderMinutes: 10, expectedVersion: hoursVersion });
    hoursVersion += 1;
    expect([await earned(), (await effects()).length]).toEqual([pay, logged]);
  });
});
