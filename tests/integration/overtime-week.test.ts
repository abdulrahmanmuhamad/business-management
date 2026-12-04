import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, closeMonthAgain, createDatabasePool, createScheduleVersion, createTenantFoundation, createTimeLog,
  provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readPaySettings, reopenMonth as reopenMonthNow, savePaySettings, setPayRate, startMonthClosing
} from "@bm/database";
import { keepClosedMonthCopies } from "./month-copy-worker";
import { payAddsUp } from "../../apps/web/app/pay/my-pay";
// Migration 209: the closed version is kept before a reopening; run the month-copy worker first, as the app does.
const reopenMonth = async (...args: Parameters<typeof reopenMonthNow>) => { await keepClosedMonthCopies(copyWorker); return reopenMonthNow(...args); };

// Audit FIN-G (migration 198; owner decisions 1.1–1.2): overtime is the hours over 40 in each Monday-to-Sunday week,
// at 1.5x, whatever dates a report or pay period asks for.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const copyWorker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", worker = "";
const hour = 3600_000;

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
async function compute(from: string, through: string) {
  const c = await inspect.connect();
  try {
    await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
    return (await c.query<{ v: { overtime_seconds: string; earned_minor: string; paid_seconds: string; days: { date: string; overtime_seconds: string }[] } }>(
      "SELECT bm.pay_compute($1,$2,$3::date,$4::date) v", [tenant, worker, from, through])).rows[0]?.v;
  } finally { await c.query("ROLLBACK"); c.release(); }
}
// The week of Monday 16 Nov to Sunday 22 Nov 2026: 8 hours every day, 56 hours, 16 over the line.
const week = ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21", "2026-11-22"];

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic overtime", legalEntityName: "Synthetic entity",
    locationName: "Synthetic overtime station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `ot-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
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
  await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "15", effectiveFrom: "2026-01-01" });
  const settings = await readPaySettings(pool, { sessionId: ownerSession, locationId: location });
  await savePaySettings(pool, { sessionId: ownerSession, locationId: location, overtimeEnabled: true, overtimeAfterHours: "40", overtimeMultiplier: "1.5",
    defaultFrequency: "weekly", defaultPayWeekday: 7, defaultAnchor: null, rateManagers: null, expectedVersion: settings.version });
  await settingsSinceJanuary();
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), copyWorker.end()]); });

// Settings now start on the day they're saved (migration 202, FIN-C); these tests want them in force since January.
async function settingsSinceJanuary() {
  const c = await inspect.connect();
  try {
    await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
    await c.query(`UPDATE bm.pay_policy_history SET effective_from = '2026-01-01' WHERE tenant_id = $1 AND location_id = $2
      AND effective_from = (SELECT max(effective_from) FROM bm.pay_policy_history WHERE tenant_id = $1 AND location_id = $2)`, [tenant, location]);
    await c.query("COMMIT");
  } finally { c.release(); }
}

describe("overtime by the Monday-to-Sunday week", () => {
  it("the whole week: 16 of 56 hours are overtime, on the last two days", async () => {
    const all = await compute("2026-11-16", "2026-11-22");
    expect(all).toMatchObject({ paid_seconds: String(56 * 3600), overtime_seconds: String(16 * hour / 1000) });
    // 56 × $15 = $840, plus 16 × $15 × 0.5 = $120.
    expect(all?.earned_minor).toBe("96000");
    expect(all?.days.filter((d) => d.overtime_seconds !== "0").map((d) => d.date)).toEqual(["2026-11-21", "2026-11-22"]);
    // Post-#227 audit F16 (migration 211): the days add up to $840 base; the $120 premium is returned on its own.
    expect((all as unknown as { overtime_premium_minor: string }).overtime_premium_minor).toBe("12000");
    expect(payAddsUp(all?.earned_minor ?? "0", (all?.days ?? []).map((d) => (d as unknown as { earned_minor: string }).earned_minor),
      (all as unknown as { overtime_premium_minor: string }).overtime_premium_minor)).toEqual({ premium: 12000n, rounding: 0n });
  });
  it("any split of the week adds up to the same overtime and pay", async () => {
    for (const cut of ["2026-11-16", "2026-11-18", "2026-11-19", "2026-11-21"]) {
      const first = await compute("2026-11-16", cut), next = new Date(Date.parse(`${cut}T00:00:00Z`) + 24 * hour).toISOString().slice(0, 10);
      const rest = await compute(next, "2026-11-22");
      expect(Number(first?.overtime_seconds) + Number(rest?.overtime_seconds)).toBe(16 * 3600);
      expect(Number(first?.earned_minor) + Number(rest?.earned_minor)).toBe(96000);
    }
    // A report that starts mid-week (Thursday) still sees the Monday-to-Wednesday hours of that week.
    expect((await compute("2026-11-19", "2026-11-30"))?.overtime_seconds).toBe(String(16 * 3600));
    expect((await compute("2026-11-01", "2026-11-20"))?.overtime_seconds).toBe("0");
  });
});

// Audit FIN-C (migration 202): later changes to rates or settings never rewrite past pay.
describe("past pay keeps its settings", () => {
  it("turning overtime off or changing the on-time tolerance today leaves last week's pay as it was", async () => {
    const before = await compute("2026-11-16", "2026-11-22");
    let settings = await readPaySettings(pool, { sessionId: ownerSession, locationId: location });
    await savePaySettings(pool, { sessionId: ownerSession, locationId: location, overtimeEnabled: false, overtimeAfterHours: "40", overtimeMultiplier: "1.5",
      defaultFrequency: "weekly", defaultPayWeekday: 7, defaultAnchor: null, rateManagers: null, expectedVersion: settings.version });
    expect(await compute("2026-11-16", "2026-11-22")).toEqual(before);
    settings = await readPaySettings(pool, { sessionId: ownerSession, locationId: location });
    await savePaySettings(pool, { sessionId: ownerSession, locationId: location, overtimeEnabled: true, overtimeAfterHours: "30", overtimeMultiplier: "2",
      defaultFrequency: "weekly", defaultPayWeekday: 7, defaultAnchor: null, rateManagers: null, expectedVersion: settings.version });
    expect(await compute("2026-11-16", "2026-11-22")).toEqual(before);
  });
  it("refuses a rate starting in a closed month until that month is reopened", async () => {
    await startMonthClosing(pool, ownerSession);
    const c = await inspect.connect();
    try {
      await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
      await c.query("UPDATE bm.month_close_settings SET starts_with = '2026-09-01', started_at = '2020-01-01' WHERE tenant_id = $1", [tenant]);
      await c.query("COMMIT");
    } finally { c.release(); }
    await expect(setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "20", effectiveFrom: "2026-09-15" }))
      .rejects.toMatchObject({ constraint: "pay_rate_closed_month" });
    // A rate starting in the open month (this one, by the real clock) is fine.
    await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "16", effectiveFrom: new Date().toISOString().slice(0, 10) });
    const opened = await reopenMonth(pool, { sessionId: ownerSession, locationId: location, month: "2026-09-01", reason: "Rate was wrong", managersMayFix: false });
    // September is open now, but the rate would also change October, which is still closed.
    await expect(setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "20", effectiveFrom: "2026-09-15" }))
      .rejects.toMatchObject({ constraint: "pay_rate_closed_month" });
    await closeMonthAgain(pool, ownerSession, opened.reopened[0]?.id ?? "");
  });
});
