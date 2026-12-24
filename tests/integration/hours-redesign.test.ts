import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, createDatabasePool, createOwnTimeLog, discardWorkClock, createScheduleVersion, createTenantFoundation,
  provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readMyHours, readTeamHours, saveHoursSettings,
  startWorkClock, submitOwnUnscheduledWork, updateWorkClock, type HoursPerson
} from "@bm/database";
import { clockedWhole } from "../support/own-clock.js";

// Owner, 14 Nov 2026: Hours redesign. The team week across locations, late is marked even under the on-time minutes, paid time
// uses the scheduled time within them, settings per location, clock in up to two hours early.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", workerSession = "", workerRelation = "", strangerSession = "";
const shifts: Record<string, { id: string; start: number; end: number }> = {};
const minute = 60_000, hour = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");
const monday = (ms: number) => { const d = new Date(ms); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };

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
  return { relation, session: await session(user) };
}
const person = (people: readonly HoursPerson[]) => people.find((item) => item.employee_location_id === workerRelation);
const day = (people: readonly HoursPerson[], shift: string) => person(people)?.days.find((item) => item.shift_id === shifts[shift]?.id);
const team = async (shift: string) => (await readTeamHours(pool, { sessionId: ownerSession, locationId: null, weekStart: monday(shifts[shift]?.start ?? 0) })).people;

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic hours", legalEntityName: "Synthetic entity",
    locationName: "Synthetic hours station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `hours-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  const worker = await member("worker", "employee"), stranger = await member("stranger", "manager");
  workerSession = worker.session; workerRelation = worker.relation; strangerSession = stranger.session;
  const now = Math.floor(Date.now() / minute) * minute;
  const plan = { late3: [now - 30 * hour, 8], late15: [now - 54 * hour, 8], missing: [now - 14 * hour, 4], soon: [now + hour, 4] } as const;
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Synthetic hours", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: Object.values(plan).map(([start, hours]) => ({ employeeLocationId: worker.relation, localDate: iso(start).slice(0, 10), localStartAt: iso(start).slice(0, 19),
      localEndAt: iso(start + hours * hour).slice(0, 19), resolvedStartAt: iso(start), resolvedEndAt: iso(start + hours * hour), startUtcOffsetSeconds: 0,
      endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false })) });
  const rows = (await inspect.query<{ id: string; resolved_start_at: Date; resolved_end_at: Date }>(
    "SELECT id,resolved_start_at,resolved_end_at FROM bm.shift_assignments WHERE employee_location_assignment_id=$1", [worker.relation])).rows;
  for (const [name, [start]] of Object.entries(plan)) {
    const row = rows.find((item) => item.resolved_start_at.getTime() === start);
    shifts[name] = { id: row?.id ?? "", start, end: row?.resolved_end_at.getTime() ?? 0 };
  }
  const log = (name: string, late: number) => createOwnTimeLog(pool, { sessionId: workerSession, employeeLocationId: worker.relation, shiftAssignmentId: shifts[name]?.id ?? "",
    startsAt: iso((shifts[name]?.start ?? 0) + late * minute), endsAt: iso(shifts[name]?.end ?? 0), breaks: [], idempotencyKey: randomUUID() });
  for (const name of ["late3", "late15"]) await clockedWhole(inspect, shifts[name]?.id ?? "");
  await log("late3", 3); await log("late15", 15);
  await submitOwnUnscheduledWork(pool, { sessionId: workerSession, employeeLocationId: worker.relation, startsAt: iso(shifts.late3?.end ?? 0),
    endsAt: iso((shifts.late3?.end ?? 0) + 30 * minute), breaks: [], reason: "Covered until the next shift", idempotencyKey: randomUUID() });
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("Hours redesign", () => {
  it("marks late even within the on-time minutes and pays the scheduled time there", async () => {
    const people = await team("late3");
    const small = day(people, "late3"), big = day(await team("late15"), "late15");
    expect(small).toMatchObject({ status: "recorded", late_seconds: "180", worked_seconds: String(8 * 3600 - 180), paid_seconds: String(8 * 3600) });
    expect(big).toMatchObject({ status: "recorded", late_seconds: "900", paid_seconds: String(8 * 3600 - 900) });
    expect(person((await readTeamHours(pool, { sessionId: ownerSession, locationId: null, weekStart: monday(shifts.late3?.end ?? 0) })).people)?.requests).toEqual([expect.objectContaining({ seconds: "1800", reason: "Covered until the next shift" })]);
    expect(day(await team("missing"), "missing")?.status).toBe("missing");
    expect(day(await team("soon"), "soon")?.status).toBe("planned");
  });

  it("uses the location's on-time minutes, which the owner can change", async () => {
    const week = await readTeamHours(pool, { sessionId: ownerSession, locationId: location, weekStart: monday(shifts.late15?.start ?? 0) });
    const settings = week.locations[0];
    expect(settings).toMatchObject({ on_time_minutes: 5, clock_in_reminder_minutes: 15, clock_out_reminder_minutes: 10, version: 0, can_change_settings: true });
    await expect(saveHoursSettings(pool, { sessionId: ownerSession, locationId: location, onTimeMinutes: 20, clockInReminderMinutes: 15, clockOutReminderMinutes: 10, expectedVersion: 3 }))
      .rejects.toMatchObject({ code: "BM409" });
    await expect(saveHoursSettings(pool, { sessionId: workerSession, locationId: location, onTimeMinutes: 20, clockInReminderMinutes: 15, clockOutReminderMinutes: 10, expectedVersion: 0 }))
      .rejects.toMatchObject({ code: "BM403" });
    expect(await saveHoursSettings(pool, { sessionId: ownerSession, locationId: location, onTimeMinutes: 20, clockInReminderMinutes: 30, clockOutReminderMinutes: 5, expectedVersion: 0 }))
      .toMatchObject({ on_time_minutes: 20, clock_in_reminder_minutes: 30, clock_out_reminder_minutes: 5, version: 1 });
    expect(day(await team("late15"), "late15")).toMatchObject({ late_seconds: "900", paid_seconds: String(8 * 3600) });
  });

  it("shows the employee their own week only, and refuses the team week to others", async () => {
    const mine = await readMyHours(pool, { sessionId: workerSession, weekStart: monday(shifts.late3?.start ?? 0) });
    expect(mine.people.every((item) => item.employee_location_id === workerRelation)).toBe(true);
    expect(mine.locations[0]).toMatchObject({ id: location, clock_in_reminder_minutes: 30 });
    await expect(readTeamHours(pool, { sessionId: workerSession, locationId: null, weekStart: monday(Date.now()) })).rejects.toMatchObject({ code: "BM404" });
    const stranger = await readTeamHours(pool, { sessionId: strangerSession, locationId: null, weekStart: monday(Date.now()) });
    expect(stranger.people).toEqual([]);
    await expect(readTeamHours(pool, { sessionId: ownerSession, locationId: null, weekStart: "2026-11-11" })).rejects.toMatchObject({ code: "BM422" });
  });

  it("lets the employee clock in up to two hours early, but not clock out before the shift starts", async () => {
    const started = await startWorkClock(pool, { sessionId: workerSession, locationId: location, kind: "shift", sourceId: shifts.soon?.id ?? "", startedAt: null });
    expect(Date.parse(started.clock.started_at)).toBeLessThan(shifts.soon?.start ?? 0);
    await expect(updateWorkClock(pool, { sessionId: workerSession, clockId: started.clock.id, expectedVersion: started.clock.version, action: "stop", startedAt: null }))
      .rejects.toMatchObject({ code: "BM422" });
    expect(day(await team("soon"), "soon")).toMatchObject({ status: "on_shift", late_seconds: "0" });
    expect(person(await team("soon"))?.clock).toMatchObject({ kind: "shift", overdue: false });
    await discardWorkClock(pool, { sessionId: workerSession, clockId: started.clock.id, expectedVersion: started.clock.version, reason: "Synthetic mistake" });
  });
});
