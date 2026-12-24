import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, correctOwnTimeLog, createDatabasePool, createOwnTimeLog, createScheduleVersion, createTenantFoundation,
  discardWorkClock, getMyWorkClock, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readClockHistory, readHoursRequests,
  readTeamHours, reviewUnscheduledWork, startWorkClock, submitOwnUnscheduledWork, updateWorkClock
} from "@bm/database";
import { pressedAt } from "../support/own-clock.js";

// Owner decision, 23 Dec 2026 (migration 282): a person cannot add paid time to their own day without approval.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Clock approval tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), location = randomUUID(), minute = 60_000, hour = 60 * minute;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");
const needsApproval = { code: "BM422", constraint: "own_time_needs_approval" };
const live = Math.floor(Date.now() / minute) * minute - 3 * hour, past = live - 30 * hour;
let ownerUser = "", owner = "", worker = "", other = "", relation = "", liveShift = "", pastShift = "", logId = "";

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function employee(label: string) {
  const user = await provisionIdentity(pool, { email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  return { session: await session(user),
    relation: await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() }) };
}
const day = (ms: number) => iso(ms).slice(0, 10);
const monday = (ms: number) => { const date = new Date(ms); date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7); return date.toISOString().slice(0, 10); };
const history = () => readClockHistory(pool, { sessionId: owner, locationId: location, from: day(past), through: day(live) });
const open = async () => { const { clock } = await getMyWorkClock(pool, { sessionId: worker }); if (clock === null) throw new Error("No open clock."); return clock; };
const step = async (action: "adjust_start" | "stop" | "finish", startedAt: string | null = null) => {
  const clock = await open();
  return updateWorkClock(pool, { sessionId: worker, clockId: clock.id, expectedVersion: clock.version, action, startedAt });
};
const ownLog = (shift: string, startsAt: string, endsAt: string, breaks: { startsAt: string; endsAt: string }[] = []) => createOwnTimeLog(pool,
  { sessionId: worker, employeeLocationId: relation, shiftAssignmentId: shift, startsAt, endsAt, breaks, idempotencyKey: randomUUID() });

beforeAll(async () => {
  const legalEntity = randomUUID();
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic approvals", legalEntityName: "Synthetic entity",
    locationName: "Synthetic station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `approval-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  const first = await employee("worker"), second = await employee("other");
  worker = first.session; relation = first.relation; other = second.session;
  const shift = (start: number) => ({ employeeLocationId: relation, localDate: day(start), localStartAt: iso(start).slice(0, 19), localEndAt: iso(start + 8 * hour).slice(0, 19),
    resolvedStartAt: iso(start), resolvedEndAt: iso(start + 8 * hour), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false });
  const draft = await createScheduleVersion(pool, { sessionId: owner, locationId: location, label: "Synthetic", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: owner, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(), assignments: [shift(past), shift(live)] });
  const rows = (await inspect.query<{ id: string }>("SELECT id FROM bm.shift_assignments WHERE employee_location_assignment_id=$1 ORDER BY resolved_start_at", [relation])).rows;
  pastShift = rows[0]?.id ?? ""; liveShift = rows[1]?.id ?? "";
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("clock changes need approval", () => {
  it("needs a reason to discard a clock, and the owner sees it", async () => {
    const { clock } = await startWorkClock(pool, { sessionId: worker, locationId: location, kind: "shift", sourceId: liveShift, startedAt: null });
    const discard = (sessionId: string, reason: string, expectedVersion = clock.version) => discardWorkClock(pool, { sessionId, clockId: clock.id, expectedVersion, reason });
    await expect(discard(worker, "  ")).rejects.toMatchObject({ code: "BM422" });
    await expect(discard(other, "Not mine")).rejects.toMatchObject({ code: "BM404" });
    await expect(discard(worker, "Old page", clock.version + 1)).rejects.toMatchObject({ code: "BM409" });
    // The old way to discard, without a reason, is closed.
    await expect(updateWorkClock(pool, { sessionId: worker, clockId: clock.id, expectedVersion: clock.version, action: "cancel" as never, startedAt: null })).rejects.toMatchObject({ code: "BM422" });
    await discard(worker, "Clocked in by mistake");
    expect((await getMyWorkClock(pool, { sessionId: worker })).clock).toBeNull();
    const seen = (await history()).clocks.find((item) => item.id === clock.id);
    expect(seen).toMatchObject({ status: "cancelled", name: "Synthetic worker", changes: [{ kind: "discarded", reason: "Clocked in by mistake" }] });
  });

  it("keeps the press, frees a later start and records it, and refuses an earlier one", async () => {
    const { clock } = await startWorkClock(pool, { sessionId: worker, locationId: location, kind: "shift", sourceId: liveShift, startedAt: null });
    await pressedAt(inspect, clock.id, iso(live + hour));
    await expect(step("adjust_start", iso(live))).rejects.toMatchObject(needsApproval);
    await step("adjust_start", iso(live + 90 * minute));
    await step("adjust_start", iso(live + hour));
    const seen = (await history()).clocks.find((item) => item.id === clock.id);
    expect(seen?.changes.map((item) => [item.kind, Date.parse(item.from_at), Date.parse(item.to_at ?? "")])).toEqual([
      ["start_changed", live + hour, live + 90 * minute], ["start_changed", live + 90 * minute, live + hour]]);
    await expect(readClockHistory(pool, { sessionId: worker, locationId: location, from: day(past), through: day(live) })).rejects.toMatchObject({ code: "BM404" });
  });

  it("takes the earlier start as a request that shows the press, and pays it only once approved", async () => {
    const asked = await submitOwnUnscheduledWork(pool, { sessionId: worker, employeeLocationId: relation, startsAt: iso(live), endsAt: iso(live + hour), breaks: [],
      reason: "Served customers first", idempotencyKey: randomUUID() });
    const waiting = (await readHoursRequests(pool, { sessionId: owner, locationId: location, decidedSince: day(past) })).requests;
    expect(waiting).toHaveLength(1);
    expect(Date.parse(waiting[0]?.pressed_at ?? "")).toBe(live + hour);
    const clock = await open();
    await step("stop");
    const stopped = Date.parse((await open()).stopped_at ?? "");
    // More than the clock is refused; the clock's own time is saved.
    await expect(ownLog(liveShift, iso(live), iso(stopped))).rejects.toMatchObject(needsApproval);
    const log = await ownLog(liveShift, iso(live + hour), iso(stopped));
    logId = log.id;
    await step("finish");
    const paid = async () => Number((await readTeamHours(pool, { sessionId: owner, locationId: location, weekStart: monday(live) })).people[0]?.days
      .filter((item) => Date.parse(item.recorded_start ?? "") >= live).reduce((sum, item) => sum + Number(item.paid_seconds), 0));
    const before = await paid();
    await reviewUnscheduledWork(pool, { sessionId: owner, exceptionId: asked.id, expectedVersion: asked.version, decision: "approve", notes: "", idempotencyKey: randomUUID() });
    expect(await paid() - before).toBe(3600);
    expect((await history()).clocks.find((item) => item.id === clock.id)).toMatchObject({ status: "finished" });
  });

  it("lets a person take time off their own record, or go back to the clock, but not add to it", async () => {
    const recorded = (await inspect.query<{ starts_at: Date; ends_at: Date }>("SELECT starts_at,ends_at FROM bm.time_log_revisions WHERE time_log_id=$1", [logId])).rows[0];
    const from = recorded?.starts_at.getTime() ?? 0, to = recorded?.ends_at.getTime() ?? 0;
    const correct = (expectedVersion: number, startsAt: number, endsAt: number) => correctOwnTimeLog(pool, { sessionId: worker, timeLogId: logId, expectedVersion,
      startsAt: iso(startsAt), endsAt: iso(endsAt), breaks: [], idempotencyKey: randomUUID() });
    await expect(correct(1, from - 30 * minute, to)).rejects.toMatchObject(needsApproval);
    await expect(correct(1, from, to + 30 * minute)).rejects.toMatchObject(needsApproval);
    expect((await correct(1, from + 20 * minute, to)).version).toBe(2);
    expect((await correct(2, from, to)).version).toBe(3);
  });

  it("keeps the clock's breaks in the person's own record", async () => {
    const { clock } = await startWorkClock(pool, { sessionId: worker, locationId: location, kind: "shift", sourceId: liveShift, startedAt: null });
    await pressedAt(inspect, clock.id, iso(live + 10 * minute));
    const client = await inspect.connect();
    try {
      await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_queue_executor");
      await client.query("UPDATE bm.work_clocks SET breaks=$2::jsonb,stopped_at=$3 WHERE id=$1",
        [clock.id, JSON.stringify([{ starts_at: iso(live + 20 * minute), ends_at: iso(live + 30 * minute) }]), iso(live + 50 * minute)]);
      await client.query("COMMIT");
    } finally { client.release(); }
    const range = [iso(live + 10 * minute), iso(live + 50 * minute)] as const;
    await expect(ownLog(liveShift, range[0], range[1])).rejects.toMatchObject(needsApproval);
    await expect(ownLog(liveShift, range[0], range[1], [{ startsAt: iso(live + 20 * minute), endsAt: iso(live + 30 * minute) }])).resolves.toBeDefined();
    await step("finish");
  });

  it("refuses a forgotten shift as a record; once its request is approved the shift is not missing", async () => {
    await expect(ownLog(pastShift, iso(past), iso(past + 8 * hour))).rejects.toMatchObject(needsApproval);
    const missing = async () => (await readTeamHours(pool, { sessionId: owner, locationId: location, weekStart: monday(past) })).people[0]?.days.find((item) => item.shift_id === pastShift)?.status;
    expect(await missing()).toBe("missing");
    const asked = await submitOwnUnscheduledWork(pool, { sessionId: worker, employeeLocationId: relation, startsAt: iso(past), endsAt: iso(past + 8 * hour), breaks: [],
      reason: "My phone was dead", idempotencyKey: randomUUID() });
    expect(await missing()).toBe("missing");
    await reviewUnscheduledWork(pool, { sessionId: owner, exceptionId: asked.id, expectedVersion: asked.version, decision: "approve", notes: "", idempotencyKey: randomUUID() });
    expect(await missing()).toBe("recorded");
  });

  it("keeps every clock in the history and never lets it be erased", async () => {
    const clocks = (await history()).clocks;
    expect(clocks.length).toBeGreaterThanOrEqual(3);
    const client = await inspect.connect();
    try {
      await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_queue_executor");
      await expect(client.query("DELETE FROM bm.work_clock_changes")).rejects.toMatchObject({ code: "42501" });
    } finally { await client.query("ROLLBACK"); client.release(); }
  });
});
