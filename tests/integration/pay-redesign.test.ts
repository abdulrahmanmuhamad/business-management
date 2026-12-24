import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, createDatabasePool, createOwnTimeLog, createScheduleVersion, createTenantFoundation, decideAdvance,
  delegatePermission, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readMyPay, readPayAdvances, readPayPerson,
  readPaySettings, readTeamPay, recordAdvancePaidBack, recordPay, requestOwnAdvance, savePaySettings, setPayRate, setPaySchedule
} from "@bm/database";
import { clockedWhole } from "../support/own-clock.js";

// Owner, 14 Nov 2026: Pay redesign. Hours × rate per pay period, pay schedules, paying all or part with a photo, rates only by
// the owner or managers the owner allows, advances only by the owner with money paid back by date.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", workerSession = "", worker = "", managerSession = "", managerMembership = "", shiftDay = "";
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
const team = (sessionId = ownerSession) => readTeamPay(pool, { sessionId, locationId: null, mode: "current", from: shiftDay, through: shiftDay });
const mine = async (sessionId = ownerSession) => (await team(sessionId)).rows.find((row) => row.employee_location_id === worker);

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic pay", legalEntityName: "Synthetic entity",
    locationName: "Synthetic pay station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `pay-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  const employee = await member("worker", "employee"), manager = await member("manager", "manager");
  worker = employee.relation; workerSession = employee.session; managerSession = manager.session; managerMembership = manager.membership;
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

describe("Pay redesign", () => {
  it("asks for a rate and a schedule before it can work pay out", async () => {
    expect(await mine()).toMatchObject({ status: "needs_schedule", paid_seconds: String(8 * 3600) });
    await expect(setPayRate(pool, { sessionId: managerSession, employeeLocationId: worker, hourlyRate: "15", effectiveFrom: "2026-01-01" })).rejects.toMatchObject({ code: "BM403" });
    await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "12", effectiveFrom: "2026-01-01" });
    await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "15", effectiveFrom: shiftDay });
    const settings = await readPaySettings(pool, { sessionId: ownerSession, locationId: location });
    await savePaySettings(pool, { sessionId: ownerSession, locationId: location, overtimeEnabled: false, overtimeAfterHours: "40", overtimeMultiplier: "1.5",
      defaultFrequency: "weekly", defaultPayWeekday: 4, defaultAnchor: null, rateManagers: null, expectedVersion: settings.version });
    const row = await mine();
    expect(row).toMatchObject({ status: "not_paid", rate: "15.0000", earned_minor: "12000", paid_minor: "0", due_minor: "12000", schedule: { frequency: "weekly", pay_weekday: 4, source: "location" } });
    expect(new Date(`${row?.period_end}T00:00:00Z`).getUTCDay()).toBe(4);
    expect(Date.parse(`${row?.period_end}T00:00:00Z`) - Date.parse(`${row?.period_start}T00:00:00Z`)).toBe(6 * 24 * hour);
  });

  it("hides rates from a manager until the owner allows them, then lets them set rates", async () => {
    expect((await mine(managerSession))?.rate).toBeNull();
    const settings = await readPaySettings(pool, { sessionId: ownerSession, locationId: location });
    expect(settings.managers).toEqual([expect.objectContaining({ membership_id: managerMembership, can_set_rates: false })]);
    await savePaySettings(pool, { sessionId: ownerSession, locationId: location, overtimeEnabled: false, overtimeAfterHours: "40", overtimeMultiplier: "1.5",
      defaultFrequency: "weekly", defaultPayWeekday: 4, defaultAnchor: null, rateManagers: [managerMembership], expectedVersion: settings.version });
    expect((await mine(managerSession))?.rate).toBe("15.0000");
    await setPaySchedule(pool, { sessionId: managerSession, employeeLocationIds: [worker], frequency: "semimonthly", payWeekday: null, anchor: null });
    expect((await mine())?.schedule).toMatchObject({ frequency: "semimonthly", source: "own" });
    await setPaySchedule(pool, { sessionId: managerSession, employeeLocationIds: [worker], frequency: null, payWeekday: null, anchor: null });
    expect((await mine())?.schedule).toMatchObject({ frequency: "weekly", source: "location" });
  });

  it("pays part, then the rest, with a photo; never more than is due", async () => {
    const row = await mine(); if (!row) throw new Error("no row");
    const pay = (amount: string, photo: string[], sessionId = managerSession) => recordPay(pool, { sessionId, employeeLocationId: worker, from: row.period_start, through: row.period_end,
      amountMinor: amount, method: "Cash", checkNumber: null, evidenceIds: photo, advanceId: null, advanceMinor: null, key: randomUUID() });
    await expect(pay("5000", [])).rejects.toMatchObject({ code: "BM422" });
    expect((await pay("5000", [await evidence()])).row).toMatchObject({ status: "part_paid", paid_minor: "5000", due_minor: "7000" });
    await expect(pay("7001", [await evidence()])).rejects.toMatchObject({ code: "BM409" });
    expect((await pay("7000", [await evidence()])).row).toMatchObject({ status: "paid", due_minor: "0" });
    const detail = await readPayPerson(pool, { sessionId: managerSession, employeeLocationId: worker, from: row.period_start, through: row.period_end });
    expect(detail.payments).toHaveLength(2);
    expect(detail.advances).toBeNull();
    expect(detail.days).toEqual([expect.objectContaining({ date: shiftDay, paid_seconds: String(8 * 3600), earned_minor: "12000" })]);
    const payout = await inspect.query<{ purpose: string; pay_subject_id: string }>(`SELECT pr.purpose, pr.pay_subject_id FROM bm.payroll_payment_allocations a
      JOIN bm.operation_records r ON r.tenant_id=a.tenant_id AND r.id=a.payout_record_id JOIN bm.payout_revisions pr ON pr.tenant_id=r.tenant_id AND pr.operation_revision_id=r.current_revision_id
      WHERE a.tenant_id=$1 AND a.employee_location_assignment_id=$2`, [tenant, worker]);
    expect(payout.rows.every((item) => item.purpose === "Payroll" && item.pay_subject_id === worker)).toBe(true);
  });

  it("keeps advances with the owner: approve, take back out of pay, record money paid back by date", async () => {
    const asked = await requestOwnAdvance(pool, { sessionId: workerSession, employeeLocationId: worker, amount: { currency: "USD", minorUnits: "10000" }, requestedDate: shiftDay, idempotencyKey: randomUUID() });
    await expect(readPayAdvances(pool, { sessionId: managerSession })).rejects.toMatchObject({ code: "BM404" });
    await expect(decideAdvance(pool, { sessionId: managerSession, advanceId: asked.id, approve: true, key: randomUUID() })).rejects.toMatchObject({ code: "BM403" });
    expect((await readPayAdvances(pool, { sessionId: ownerSession })).waiting).toEqual([expect.objectContaining({ id: asked.id, requested_minor: "10000" })]);
    await decideAdvance(pool, { sessionId: ownerSession, advanceId: asked.id, approve: true, key: randomUUID() });
    await expect(recordAdvancePaidBack(pool, { sessionId: managerSession, advanceId: asked.id, amountMinor: "100", paidOn: shiftDay, how: "cash", note: null, key: randomUUID() }))
      .rejects.toMatchObject({ code: "BM403" });
    const back = await recordAdvancePaidBack(pool, { sessionId: ownerSession, advanceId: asked.id, amountMinor: "4000", paidOn: shiftDay, how: "cash", note: "Handed back", key: randomUUID() });
    expect(back.advance).toMatchObject({ given_minor: "10000", repaid_minor: "4000", left_minor: "6000" });
    await expect(recordAdvancePaidBack(pool, { sessionId: ownerSession, advanceId: asked.id, amountMinor: "6001", paidOn: shiftDay, how: "cash", note: null, key: randomUUID() }))
      .rejects.toMatchObject({ code: "BM409" });
    // A longer pay period holds the payments made for the week inside it; a raise from that day leaves more due.
    await setPaySchedule(pool, { sessionId: ownerSession, employeeLocationIds: [worker], frequency: "monthly", payWeekday: null, anchor: null });
    expect(await mine()).toMatchObject({ paid_minor: "12000", due_minor: "0", advance_left_minor: "6000" });
    expect((await mine(managerSession))?.advance_left_minor).toBeNull();
    // The two-week period ends on the weekly pay day (Thursday) that closes the shift's week, so it always holds that week,
    // whatever day the test runs on.
    const weekEnd = new Date(`${shiftDay}T00:00:00Z`); weekEnd.setUTCDate(weekEnd.getUTCDate() + ((4 - weekEnd.getUTCDay() + 7) % 7));
    await setPaySchedule(pool, { sessionId: ownerSession, employeeLocationIds: [worker], frequency: "biweekly", payWeekday: 4, anchor: weekEnd.toISOString().slice(0, 10) });
    await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "30", effectiveFrom: shiftDay });
    const fresh = await mine(); if (!fresh) throw new Error("no row");
    expect(fresh).toMatchObject({ status: "part_paid", earned_minor: "24000", paid_minor: "12000", due_minor: "12000" });
    const paid = await recordPay(pool, { sessionId: ownerSession, employeeLocationId: worker, from: fresh.period_start, through: fresh.period_end, amountMinor: "6000",
      method: "Check", checkNumber: "1042", evidenceIds: [await evidence()], advanceId: asked.id, advanceMinor: "6000", key: randomUUID() });
    expect(paid.row).toMatchObject({ status: "paid", paid_minor: "24000", advance_left_minor: "0" });
    const advances = await readPayAdvances(pool, { sessionId: ownerSession });
    expect(advances.closed[0]?.repayments.map((item) => item.how)).toEqual(["cash", "pay"]);
  });

  // Post-#240 audit CP24 (migration 222): the same decision repeated with the same key and the version the page showed
  // replays its first answer, even though the version has moved; a different decision with that key conflicts.
  it("replays a repeated advance decision instead of refusing it", async () => {
    const asked = await requestOwnAdvance(pool, { sessionId: workerSession, employeeLocationId: worker, amount: { currency: "USD", minorUnits: "2500" }, requestedDate: shiftDay, idempotencyKey: randomUUID() });
    const shown = (await readPayAdvances(pool, { sessionId: ownerSession })).waiting.find((a) => a.id === asked.id);
    const key = randomUUID(), request = { sessionId: ownerSession, advanceId: asked.id, approve: true, key, expectedVersion: Number(shown?.version) };
    const first = await decideAdvance(pool, request);
    const again = await decideAdvance(pool, request);
    expect(again.advance).toEqual(first.advance);
    expect(Number(first.advance.version)).toBeGreaterThan(Number(shown?.version));
    const transitions = await inspect.query<{ n: number }>("SELECT count(*)::int AS n FROM bm.audit_events WHERE tenant_id=$1 AND record_id=$2 AND action LIKE '%advance%decid%'", [tenant, asked.id]);
    expect(transitions.rows[0]?.n ?? 0).toBeLessThanOrEqual(1);
    await expect(decideAdvance(pool, { ...request, approve: false })).rejects.toMatchObject({ code: "BM409" });
  });
  // Post-#252 audit CP24 (migration 231): the command keeps its first answer under the request's key, so a request
  // without a version (still accepted) is replayed too, a replay answers what the first call answered even after the
  // advance changed, two identical requests at once give one decision, and a changed request or a stale version is
  // refused.
  it("replays an advance decision sent without a version, with its first answer after later changes", async () => {
    const ask = () => requestOwnAdvance(pool, { sessionId: workerSession, employeeLocationId: worker, amount: { currency: "USD", minorUnits: "1500" }, requestedDate: shiftDay, idempotencyKey: randomUUID() });
    const decisions = async (id: string) => (await inspect.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM bm.audit_events WHERE tenant_id=$1 AND record_id=$2 AND action LIKE '%advance%decid%'", [tenant, id])).rows[0]?.n ?? 0;
    const asked = await ask();
    const request = { sessionId: ownerSession, advanceId: asked.id, approve: true, key: randomUUID() };
    const first = await decideAdvance(pool, request);
    expect(await decideAdvance(pool, request)).toEqual(first);
    // The advance changes afterwards (part paid back): a retry still gets the first answer.
    await recordAdvancePaidBack(pool, { sessionId: ownerSession, advanceId: asked.id, amountMinor: "500", paidOn: shiftDay, how: "cash", note: null, key: randomUUID() });
    expect(await decideAdvance(pool, request)).toEqual(first);
    expect(await decisions(asked.id)).toBeLessThanOrEqual(1);
    // The same key with another decision or another advance is refused.
    await expect(decideAdvance(pool, { ...request, approve: false })).rejects.toMatchObject({ code: "BM409" });
    const other = await ask();
    await expect(decideAdvance(pool, { ...request, advanceId: other.id })).rejects.toMatchObject({ code: "BM409" });
    // Two identical requests at once: one decision, the same answer.
    const both = { sessionId: ownerSession, advanceId: other.id, approve: false, key: randomUUID() };
    const [a, b] = await Promise.all([decideAdvance(pool, both), decideAdvance(pool, both)]);
    expect(a).toEqual(b);
    expect(await decisions(other.id)).toBeLessThanOrEqual(1);
    // A new request sent with a version that is out of date is refused by the version rule.
    const third = await ask();
    await decideAdvance(pool, { sessionId: ownerSession, advanceId: third.id, approve: true, key: randomUUID() });
    await expect(decideAdvance(pool, { sessionId: ownerSession, advanceId: third.id, approve: false, key: randomUUID(), expectedVersion: Number(third.version) }))
      .rejects.toMatchObject({ code: "BM409" });
    // Someone who is not the owner cannot read another's answer with its key.
    await expect(decideAdvance(pool, { ...request, sessionId: workerSession })).rejects.toMatchObject({ code: "BM403" });
  });
  it("shows the employee their own pay and rate", async () => {
    const my = await readMyPay(pool, { sessionId: workerSession });
    expect(my.items).toHaveLength(1);
    expect(my.items[0]?.current).toMatchObject({ employee_location_id: worker, rate: "30.0000" });
    await expect(readTeamPay(pool, { sessionId: workerSession, locationId: null, mode: "current", from: shiftDay, through: shiftDay })).rejects.toMatchObject({ code: "BM404" });
  });

  it("works out pay periods that end on the pay day, and overtime only where it is on", async () => {
    const bounds = async (frequency: string, weekday: number | null, anchor: string | null, day: string) =>
      (await inspect.query<{ s: string; e: string }>("SELECT to_char(period_start,'YYYY-MM-DD') s, to_char(period_end,'YYYY-MM-DD') e FROM bm.pay_period_bounds($1,$2::smallint,$3::date,$4::date)",
        [frequency, weekday, anchor, day])).rows[0];
    expect(await bounds("weekly", 4, null, "2026-11-13")).toEqual({ s: "2026-11-13", e: "2026-11-19" });
    expect(await bounds("weekly", 4, null, "2026-11-19")).toEqual({ s: "2026-11-13", e: "2026-11-19" });
    expect(await bounds("biweekly", 7, "2026-01-04", "2026-11-15")).toEqual({ s: "2026-11-09", e: "2026-11-22" });
    expect(await bounds("semimonthly", null, null, "2026-11-20")).toEqual({ s: "2026-11-16", e: "2026-11-30" });
    expect(await bounds("semimonthly", null, null, "2026-02-03")).toEqual({ s: "2026-02-01", e: "2026-02-15" });
    expect(await bounds("monthly", null, null, "2026-02-03")).toEqual({ s: "2026-02-01", e: "2026-02-28" });
    const before = await mine(); if (!before) throw new Error("no row");
    const settings = await readPaySettings(pool, { sessionId: ownerSession, locationId: location });
    await savePaySettings(pool, { sessionId: ownerSession, locationId: location, overtimeEnabled: true, overtimeAfterHours: "4", overtimeMultiplier: "1.5",
      defaultFrequency: "weekly", defaultPayWeekday: 4, defaultAnchor: null, rateManagers: null, expectedVersion: settings.version });
    // Changed today, it starts today: the shift is before that.
    expect(await mine()).toMatchObject({ overtime_seconds: "0", earned_minor: before.earned_minor });
    await settingsSinceJanuary();
    // 8 paid hours, 4 over the line, at $30: 4 × 30 × 0.5 = $60 more.
    expect(await mine()).toMatchObject({ overtime_seconds: String(4 * 3600), earned_minor: String(Number(before.earned_minor) + 6000) });
  });

  // Post-#190 audit FIN-06 (migration 186): two people with the same name are told apart by id.
  it("gives each row the person's id, so two people with the same name stay apart", async () => {
    const twin = await member("worker", "employee");
    const rows = (await team()).rows.filter((row) => row.name === "Synthetic worker");
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.person_id)).size).toBe(2);
    expect(rows.find((row) => row.employee_location_id === twin.relation)?.person_id).toBe(twin.membership);
    expect(rows.find((row) => row.employee_location_id === worker)?.person_id).not.toBe(twin.membership);
  });
});
