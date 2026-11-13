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
  listShiftsOutsideCalendar,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  removeShiftsOutsideCalendar
} from "@bm/database";

// Owner decision, 13 Nov 2026: the calendar is the only place shifts are planned; the owner sees and removes published
// shifts that are not in a calendar spot. Started shifts are kept.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Outside-calendar tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", workerSession = "", otherSession = "", liveShift = "", laterShift = "", liveStart = 0;
void otherSession;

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
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic outside", legalEntityName: "Synthetic entity",
    locationName: "Synthetic outside station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `outside-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  const worker = await employee("worker"), other = await employee("other");
  workerSession = worker.session; otherSession = other.session;
  liveStart = Math.floor(Date.now() / 1000) * 1000 - 2 * 3600_000;
  const shift = (relation: string, start: number, hours: number) => ({ employeeLocationId: relation, localDate: iso(start).slice(0, 10),
    localStartAt: iso(start).slice(0, 19), localEndAt: iso(start + hours * 3600_000).slice(0, 19), resolvedStartAt: iso(start),
    resolvedEndAt: iso(start + hours * 3600_000), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false });
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Synthetic outside", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [shift(worker.relation, liveStart, 4), shift(worker.relation, liveStart + 30 * 3600_000, 4)] });
  const rows = (await inspect.query<{ id: string }>("SELECT id FROM bm.shift_assignments WHERE employee_location_assignment_id=$1 ORDER BY resolved_start_at", [worker.relation])).rows;
  liveShift = rows[0]?.id ?? ""; laterShift = rows[1]?.id ?? "";
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("shifts outside the calendar", () => {
  it("only the owner can see them", async () => {
    await expect(listShiftsOutsideCalendar(pool, { sessionId: workerSession, locationId: location })).rejects.toMatchObject({ code: "42501" });
  });

  it("lists the running and the upcoming shift; only the upcoming one can be removed", async () => {
    const { items } = await listShiftsOutsideCalendar(pool, { sessionId: ownerSession, locationId: location });
    expect(items.map((item) => [item.assignment_id, item.started, item.removable, item.person])).toEqual([
      [liveShift, true, false, "Synthetic worker"], [laterShift, false, true, "Synthetic worker"]]);
  });

  it("removes the upcoming one and keeps the running one", async () => {
    await expect(removeShiftsOutsideCalendar(pool, { sessionId: workerSession, locationId: location, assignmentIds: [laterShift], idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ code: "42501" });
    const result = await removeShiftsOutsideCalendar(pool, { sessionId: ownerSession, locationId: location, assignmentIds: [liveShift, laterShift], idempotencyKey: randomUUID() });
    expect(result).toMatchObject({ removed_shifts: 1, kept_shifts: 1 });
    const states = (await inspect.query<{ id: string; state: string }>("SELECT id, state FROM bm.shift_assignments WHERE id = ANY($1::uuid[])", [[liveShift, laterShift]])).rows;
    expect(Object.fromEntries(states.map((row) => [row.id, row.state]))).toEqual({ [liveShift]: "published", [laterShift]: "revoked" });
    expect((await listShiftsOutsideCalendar(pool, { sessionId: ownerSession, locationId: location })).items.map((item) => item.assignment_id)).toEqual([liveShift]);
  });
});
