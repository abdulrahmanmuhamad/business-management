import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, changeMembership, createDatabasePool, createScheduleVersion, createTenantFoundation, createTimeLog,
  provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion
} from "@bm/database";

// Migration 270 (owner, 18 Dec 2026): a suspended account stayed on the station schedule. When a location record
// stops being active, its shifts that have not started are removed; started or recorded shifts are kept.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", membership = "", worker = "", other = "";
const DAY = 86_400_000;
const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
const past = day(-2), next = day(2), later = day(3);

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function person(label: string) {
  const user = await provisionIdentity(pool, { email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true });
  const id = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z' WHERE tenant_id=$1 AND id=$2", [tenant, id]);
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: id, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { id, relation };
}
const shift = (relation: string, date: string) => ({ employeeLocationId: relation, localDate: date, localStartAt: `${date}T08:00:00`, localEndAt: `${date}T16:00:00`,
  resolvedStartAt: `${date}T08:00:00Z`, resolvedEndAt: `${date}T16:00:00Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false });
async function shifts(relation: string) {
  return (await inspect.query<{ day: string; state: string; reason: string | null }>(
    `SELECT a.local_assignment_date::text AS day, a.state, r.reason FROM bm.shift_assignments a
       LEFT JOIN bm.shift_removals r ON r.tenant_id = a.tenant_id AND r.assignment_id = a.id
      WHERE a.tenant_id = $1 AND a.employee_location_assignment_id = $2 ORDER BY a.local_assignment_date`, [tenant, relation])).rows;
}
async function version(id: string) {
  return (await inspect.query<{ version: number }>("SELECT version FROM bm.tenant_memberships WHERE id=$1", [id])).rows[0]?.version ?? 0;
}

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic suspend", legalEntityName: "Synthetic entity",
    locationName: "Synthetic suspend station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `sus-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  const a = await person("suspended"), b = await person("colleague");
  membership = a.id; worker = a.relation; other = b.relation;
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Synthetic days", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [shift(worker, past), shift(worker, next), shift(worker, later), shift(other, next)] });
  const pastShift = (await inspect.query<{ id: string }>("SELECT id FROM bm.shift_assignments WHERE employee_location_assignment_id=$1 AND local_assignment_date=$2", [worker, past])).rows[0]?.id ?? "";
  await createTimeLog(pool, { sessionId: ownerSession, locationId: location, employeeLocationId: worker, shiftAssignmentId: pastShift,
    startsAt: `${past}T08:00:00Z`, endsAt: `${past}T16:00:00Z`, breaks: [], idempotencyKey: randomUUID() });
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("a suspended person leaves the schedule", () => {
  it("suspending removes the shifts that have not started and keeps the worked one", async () => {
    await changeMembership(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: membership, role: "employee", status: "suspended",
      expectedVersion: await version(membership), idempotencyKey: randomUUID() });
    expect(await shifts(worker)).toEqual([
      { day: past, state: "published", reason: null },
      { day: next, state: "revoked", reason: "Removed automatically: this person is no longer active here." },
      { day: later, state: "revoked", reason: "Removed automatically: this person is no longer active here." }]);
    // The remover is the owner who suspended the account.
    const by = (await inspect.query<{ by: string }>(`SELECT DISTINCT r.removed_by_actor_id::text AS by FROM bm.shift_removals r
      JOIN bm.shift_assignments a ON a.tenant_id = r.tenant_id AND a.id = r.assignment_id WHERE a.employee_location_assignment_id = $1`, [worker])).rows;
    expect(by).toEqual([{ by: ownerUser }]);
    // Nobody else's shift is touched.
    expect(await shifts(other)).toEqual([{ day: next, state: "published", reason: null }]);
  });
  it("reactivating does not bring removed shifts or the location back", async () => {
    await changeMembership(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: membership, role: "employee", status: "active",
      expectedVersion: await version(membership), idempotencyKey: randomUUID() });
    expect((await shifts(worker)).map((row) => row.state)).toEqual(["published", "revoked", "revoked"]);
    const records = (await inspect.query<{ status: string }>("SELECT status FROM bm.employee_location_assignments WHERE id=$1", [worker])).rows;
    expect(records).toEqual([{ status: "inactive" }]);
  });
});
