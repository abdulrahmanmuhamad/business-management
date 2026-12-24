import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createScheduleVersion,
  createTenantFoundation,
  getMyWorkClock,
  listClockedIn,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  removeShiftAssignment,
  startWorkClock,
  updateWorkClock
} from "@bm/database";
import { pressedAt } from "../support/own-clock.js";

// Owner decision, 12 Nov 2026: Clock in is kept on the server, managers see who is clocked in, the start time can be
// changed before Clock out.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Work clock tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", workerSession = "", otherSession = "", liveShift = "", laterShift = "", liveStart = 0;

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function employee(label: string) {
  const user = await provisionIdentity(pool, { email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { relation, session: await session(user) };
}
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic clock", legalEntityName: "Synthetic entity",
    locationName: "Synthetic clock station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `clock-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  const worker = await employee("worker"), other = await employee("other");
  workerSession = worker.session; otherSession = other.session;
  liveStart = Math.floor(Date.now() / 1000) * 1000 - 2 * 3600_000;
  const shift = (relation: string, start: number, hours: number) => ({ employeeLocationId: relation, localDate: iso(start).slice(0, 10),
    localStartAt: iso(start).slice(0, 19), localEndAt: iso(start + hours * 3600_000).slice(0, 19), resolvedStartAt: iso(start),
    resolvedEndAt: iso(start + hours * 3600_000), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false });
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Synthetic clock", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [shift(worker.relation, liveStart, 4), shift(worker.relation, liveStart + 30 * 3600_000, 4)] });
  const rows = (await inspect.query<{ id: string }>("SELECT id FROM bm.shift_assignments WHERE employee_location_assignment_id=$1 ORDER BY resolved_start_at", [worker.relation])).rows;
  liveShift = rows[0]?.id ?? ""; laterShift = rows[1]?.id ?? "";
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("server-side clock", () => {
  let clock = { id: "", version: 0 };

  it("refuses a shift that is not running or not mine", async () => {
    await expect(startWorkClock(pool, { sessionId: workerSession, locationId: location, kind: "shift", sourceId: laterShift, startedAt: null }))
      .rejects.toMatchObject({ code: "BM422" });
    await expect(startWorkClock(pool, { sessionId: otherSession, locationId: location, kind: "shift", sourceId: liveShift, startedAt: null }))
      .rejects.toMatchObject({ code: "BM404" });
  });

  it("refuses a start before the shift or in the future", async () => {
    for (const startedAt of [iso(liveStart - 3 * 3600_000), iso(Date.now() + 600_000)]) {
      await expect(startWorkClock(pool, { sessionId: workerSession, locationId: location, kind: "shift", sourceId: liveShift, startedAt }))
        .rejects.toMatchObject({ code: "BM422" });
    }
  });

  it("always starts when Clock in is pressed, once, and the manager sees it", async () => {
    // Owner, 23 Dec 2026: an earlier start is a request, never a start.
    await expect(startWorkClock(pool, { sessionId: workerSession, locationId: location, kind: "shift", sourceId: liveShift, startedAt: iso(liveStart + 600_000) }))
      .rejects.toMatchObject({ code: "BM422", constraint: "own_time_needs_approval" });
    const started = await startWorkClock(pool, { sessionId: workerSession, locationId: location, kind: "shift", sourceId: liveShift, startedAt: null });
    clock = { id: started.clock.id, version: started.clock.version };
    expect(Math.abs(Date.parse(started.clock.started_at) - Date.now())).toBeLessThan(5_000);
    expect(started.clock.pressed_at).toBe(started.clock.started_at);
    // The rest of this file needs a clock that was pressed ten minutes into the shift.
    await pressedAt(inspect, clock.id, iso(liveStart + 600_000));
    await expect(startWorkClock(pool, { sessionId: workerSession, locationId: location, kind: "shift", sourceId: liveShift, startedAt: null }))
      .rejects.toMatchObject({ code: "BM409" });
    expect((await getMyWorkClock(pool, { sessionId: workerSession })).clock?.id).toBe(clock.id);
    expect((await getMyWorkClock(pool, { sessionId: otherSession })).clock).toBeNull();
    const seen = await listClockedIn(pool, { sessionId: ownerSession, locationId: location });
    expect(seen.items).toEqual([expect.objectContaining({ person: "Synthetic worker", on_break: false, stopped: false })]);
    await expect(listClockedIn(pool, { sessionId: otherSession, locationId: location })).rejects.toMatchObject({ code: "42501" });
  });

  it("a shift with an open clock cannot be removed", async () => {
    const version = (await inspect.query<{ version: number }>("SELECT version FROM bm.shift_assignments WHERE id=$1", [liveShift])).rows[0]?.version ?? 1;
    await expect(removeShiftAssignment(pool, { sessionId: ownerSession, locationId: location, assignmentId: liveShift, expectedVersion: version,
      reason: "Synthetic", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM422" });
  });

  it("changes the start, takes a break, stops and finishes", async () => {
    const step = async (action: "adjust_start" | "break_start" | "break_end" | "stop" | "finish", startedAt: string | null = null) => {
      const result = await updateWorkClock(pool, { sessionId: workerSession, clockId: clock.id, expectedVersion: clock.version, action, startedAt });
      clock = { id: clock.id, version: result.clock?.version ?? clock.version + 1 };
      return result;
    };
    await expect(updateWorkClock(pool, { sessionId: workerSession, clockId: clock.id, expectedVersion: clock.version + 3, action: "break_start", startedAt: null }))
      .rejects.toMatchObject({ code: "BM409" });
    await expect(updateWorkClock(pool, { sessionId: otherSession, clockId: clock.id, expectedVersion: clock.version, action: "finish", startedAt: null }))
      .rejects.toMatchObject({ code: "BM404" });
    await expect(step("adjust_start", iso(liveStart + 300_000))).rejects.toMatchObject({ code: "BM422", constraint: "own_time_needs_approval" });
    expect(Date.parse((await step("adjust_start", iso(liveStart + 900_000))).clock?.started_at ?? "")).toBe(liveStart + 900_000);
    // Back to the press is still free.
    expect(Date.parse((await step("adjust_start", iso(liveStart + 600_000))).clock?.started_at ?? "")).toBe(liveStart + 600_000);
    expect((await step("break_start")).clock?.break_started_at).not.toBeNull();
    await new Promise((done) => setTimeout(done, 1100));
    const ended = await step("break_end");
    expect(ended.clock?.breaks).toHaveLength(1);
    const stopped = await step("stop");
    expect(stopped.clock?.stopped_at).not.toBeNull();
    // Post-#240 audit CP22 (migration 221): the moment of clocking out is kept, at or after the paid end.
    expect(stopped.clock?.clocked_out_at).toBeTruthy();
    expect(Date.parse(String(stopped.clock?.clocked_out_at))).toBeGreaterThanOrEqual(Date.parse(String(stopped.clock?.stopped_at)));
    await expect(step("adjust_start", iso(liveStart + 600_000))).rejects.toMatchObject({ code: "BM422" });
    expect((await step("finish")).status).toBe("finished");
    expect((await getMyWorkClock(pool, { sessionId: workerSession })).clock).toBeNull();
    expect((await listClockedIn(pool, { sessionId: ownerSession, locationId: location })).items).toEqual([]);
  });
});
