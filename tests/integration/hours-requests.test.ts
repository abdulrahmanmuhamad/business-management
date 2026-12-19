import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, correctUnscheduledWork, createDatabasePool, createScheduleVersion, createTenantFoundation, createTimeLog,
  provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readHoursRequests, reviewUnscheduledWork, submitOwnUnscheduledWork
} from "@bm/database";

// Migration 273 (owner, 18 Dec 2026): Hours › Requests names the person and place, shows the time already clocked over a
// request, and lets the owner approve only the part that is new (trim the request, then approve it).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
const date = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
const next = new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
let ownerUser = "", ownerSession = "", worker = "", employeeSession = "", requestId = "";

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
const requests = () => readHoursRequests(pool, { sessionId: ownerSession, locationId: null, decidedSince: date });

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic requests", legalEntityName: "Synthetic entity",
    locationName: "Synthetic requests station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `req-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  const user = await provisionIdentity(pool, { email: `req-worker-${randomUUID()}@example.test`, name: "Synthetic night worker", emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z' WHERE tenant_id=$1 AND id=$2", [tenant, membership]);
  worker = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: membership, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  employeeSession = await session(user);
  // The employee asks for the whole night before any clock time is saved.
  requestId = (await submitOwnUnscheduledWork(pool, { sessionId: employeeSession, employeeLocationId: worker, startsAt: `${date}T19:00:00Z`, endsAt: `${next}T07:00:00Z`,
    breaks: [], reason: "forgot to clock in", idempotencyKey: randomUUID() })).id;
  // Then the owner records the shift's clock time for the first eight hours.
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Synthetic night", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: worker, localDate: date, localStartAt: `${date}T19:00:00`, localEndAt: `${next}T03:00:00`, resolvedStartAt: `${date}T19:00:00Z`,
      resolvedEndAt: `${next}T03:00:00Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false }] });
  const shift = (await inspect.query<{ id: string }>("SELECT id FROM bm.shift_assignments WHERE tenant_id=$1 AND employee_location_assignment_id=$2", [tenant, worker])).rows[0]?.id ?? "";
  await createTimeLog(pool, { sessionId: ownerSession, locationId: location, employeeLocationId: worker, shiftAssignmentId: shift,
    startsAt: `${date}T19:00:00Z`, endsAt: `${next}T03:00:00Z`, breaks: [], idempotencyKey: randomUUID() });
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("Hours › Requests", () => {
  it("names the person and place and shows the time already clocked over the request", async () => {
    const answer = await requests();
    expect(answer.locations).toEqual([{ id: location, name: "Synthetic requests station", timezone: "UTC" }]);
    expect(answer.requests).toHaveLength(1);
    expect(answer.requests[0]).toMatchObject({ id: requestId, state: "pending", name: "Synthetic night worker", location_name: "Synthetic requests station",
      reason: "forgot to clock in", seconds: "43200", can_decide: true, reviewed_at: null, reviewed_by_name: null,
      recorded: [{ starts_at: `${date}T19:00:00+00:00`, ends_at: `${next}T03:00:00+00:00` }] });
  });
  it("refuses approving the whole request over clock time, and approves only the new part once trimmed", async () => {
    const asked = (await requests()).requests[0];
    if (!asked) throw new Error("request missing");
    await expect(reviewUnscheduledWork(pool, { sessionId: ownerSession, exceptionId: requestId, expectedVersion: asked.version, decision: "approve", idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ code: "BM409" });
    const trimmed = await correctUnscheduledWork(pool, { sessionId: ownerSession, exceptionId: requestId, expectedVersion: asked.version,
      startsAt: `${next}T03:00:00Z`, endsAt: `${next}T07:00:00Z`, breaks: [], reason: asked.reason, idempotencyKey: randomUUID() });
    expect(trimmed.state).toBe("pending");
    await reviewUnscheduledWork(pool, { sessionId: ownerSession, exceptionId: requestId, expectedVersion: trimmed.version, decision: "approve", idempotencyKey: randomUUID() });
    const [done] = (await requests()).requests;
    expect(done).toMatchObject({ state: "approved", seconds: "14400", reason: "forgot to clock in", reviewed_by_name: "Synthetic owner", reviewed_by_me: true, can_decide: false, recorded: [] });
  });
  it("is not open to an employee", async () => {
    await expect(readHoursRequests(pool, { sessionId: employeeSession, locationId: null, decidedSince: date })).rejects.toMatchObject({ code: "BM404" });
  });
});
