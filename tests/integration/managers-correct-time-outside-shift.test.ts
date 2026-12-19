import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, correctTimeLog, createDatabasePool, createScheduleVersion, createTenantFoundation, createTimeLog,
  provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion
} from "@bm/database";

// Migration 272 (owner, 18 Dec 2026): the owner moved an employee's start before the scheduled start and was refused
// ("approved work coverage required", shown as access denied). The owner, a partner or a manager may now correct a
// time to start up to 12 hours before the shift and end up to 12 hours after it; employees and support are unchanged.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
const date = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
let ownerUser = "", ownerSession = "", worker = "", employeeSession = "", logId = "";

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function current() {
  return (await inspect.query<{ starts: string; ends: string; version: number }>(
    `SELECT to_char(v.starts_at AT TIME ZONE 'UTC','HH24:MI') AS starts, to_char(v.ends_at AT TIME ZONE 'UTC','HH24:MI') AS ends, g.current_version AS version
       FROM bm.time_logs g JOIN bm.time_log_revisions v ON v.tenant_id = g.tenant_id AND v.id = g.current_revision_id
      WHERE g.tenant_id = $1 AND g.id = $2`, [tenant, logId])).rows[0];
}
const correct = async (sessionId: string, startsAt: string, endsAt: string) => correctTimeLog(pool, { sessionId, locationId: location, timeLogId: logId,
  expectedVersion: (await current())?.version ?? 1, startsAt, endsAt, breaks: [], notes: "Synthetic correction", idempotencyKey: randomUUID() });

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic early start", legalEntityName: "Synthetic entity",
    locationName: "Synthetic early station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `early-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  const user = await provisionIdentity(pool, { email: `early-worker-${randomUUID()}@example.test`, name: "Synthetic worker", emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z' WHERE tenant_id=$1 AND id=$2", [tenant, membership]);
  worker = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: membership, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  employeeSession = await session(user);
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Synthetic day", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: worker, localDate: date, localStartAt: `${date}T08:00:00`, localEndAt: `${date}T16:00:00`, resolvedStartAt: `${date}T08:00:00Z`,
      resolvedEndAt: `${date}T16:00:00Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false }] });
  const shift = (await inspect.query<{ id: string }>("SELECT id FROM bm.shift_assignments WHERE tenant_id=$1 AND employee_location_assignment_id=$2", [tenant, worker])).rows[0]?.id ?? "";
  logId = (await createTimeLog(pool, { sessionId: ownerSession, locationId: location, employeeLocationId: worker, shiftAssignmentId: shift,
    startsAt: `${date}T08:00:00Z`, endsAt: `${date}T16:00:00Z`, breaks: [], idempotencyKey: randomUUID() })).id;
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("the owner corrects a time outside the shift", () => {
  it("sets the start before the scheduled start and the end after the scheduled end", async () => {
    await correct(ownerSession, `${date}T06:30:00Z`, `${date}T16:00:00Z`);
    expect(await current()).toMatchObject({ starts: "06:30", ends: "16:00" });
    await correct(ownerSession, `${date}T06:30:00Z`, `${date}T18:15:00Z`);
    expect(await current()).toMatchObject({ starts: "06:30", ends: "18:15" });
  });
  it("refuses more than 12 hours outside the shift, so a wrong day is not saved", async () => {
    const before = await current();
    const previousDay = new Date(Date.parse(`${date}T08:00:00Z`) - 13 * 3_600_000).toISOString();
    await expect(correct(ownerSession, previousDay, `${date}T16:00:00Z`)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await current()).toEqual(before);
  });
  it("still refuses an employee correcting the location's record", async () => {
    const before = await current();
    await expect(correct(employeeSession, `${date}T07:00:00Z`, `${date}T16:00:00Z`)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await current()).toEqual(before);
  });
});
