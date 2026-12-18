import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, createDatabasePool, createScheduleVersion, createTenantFoundation, createTimeLog,
  provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, reviewUnscheduledWork, setPayRate, submitOwnUnscheduledWork
} from "@bm/database";

// Migration 269 (owner, 17 Dec 2026): time that two records cover is paid once. Records approved before migration 268
// can overlap clock time (staging showed a 25h 48m day); pay and Hours count each minute once.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", workerSession = "", worker = "";
const day = "2026-11-24";

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function asExecutor<T>(sql: string, params: unknown[]): Promise<T> {
  const c = await inspect.connect();
  try {
    await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
    return (await c.query<{ v: T }>(sql, params)).rows[0]?.v as T;
  } finally { await c.query("ROLLBACK"); c.release(); }
}
type Pay = { paid_seconds: string; earned_minor: string; days: { date: string; paid_seconds: string }[] };
type Week = { people: { paid_seconds: string; worked_seconds: string }[] } & Record<string, unknown>;

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic overlap", legalEntityName: "Synthetic entity",
    locationName: "Synthetic overlap station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `ov-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  const user = await provisionIdentity(pool, { email: `ov-worker-${randomUUID()}@example.test`, name: "Synthetic worker", emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z' WHERE tenant_id=$1 AND id=$2", [tenant, membership]);
  worker = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: membership, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  workerSession = await session(user);
  await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "10", effectiveFrom: "2026-01-01" });

  // The old shape: the extra time 08:00–20:00 was approved first, then a clock record 14:00–20:00 was added over it.
  const asked = await submitOwnUnscheduledWork(pool, { sessionId: workerSession, locationId: location, employeeLocationId: worker,
    startsAt: `${day}T08:00:00Z`, endsAt: `${day}T20:00:00Z`, breaks: [], reason: "Covered the whole day", idempotencyKey: randomUUID() });
  await reviewUnscheduledWork(pool, { sessionId: ownerSession, exceptionId: asked.id, expectedVersion: 1, decision: "approve", idempotencyKey: randomUUID() });
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Synthetic day", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: worker, localDate: day, localStartAt: `${day}T14:00:00`, localEndAt: `${day}T20:00:00`,
      resolvedStartAt: `${day}T14:00:00Z`, resolvedEndAt: `${day}T20:00:00Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false }] });
  const shift = (await inspect.query<{ id: string }>("SELECT id FROM bm.shift_assignments WHERE employee_location_assignment_id=$1", [worker])).rows[0]?.id ?? "";
  await createTimeLog(pool, { sessionId: ownerSession, locationId: location, employeeLocationId: worker, shiftAssignmentId: shift,
    startsAt: `${day}T14:00:00Z`, endsAt: `${day}T20:00:00Z`, breaks: [], idempotencyKey: randomUUID() });
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("overlapping time records are counted once", () => {
  it("the records really overlap (18 recorded hours over 12 real hours)", async () => {
    const rows = (await inspect.query<{ hours: string }>(`SELECT sum(EXTRACT(EPOCH FROM v.ends_at - v.starts_at))/3600 AS hours
      FROM bm.time_logs g JOIN bm.time_log_revisions v ON v.tenant_id = g.tenant_id AND v.id = g.current_revision_id
      WHERE g.tenant_id = $1 AND g.current_state = 'active'`, [tenant])).rows;
    expect(Number(rows[0]?.hours)).toBe(18);
  });
  it("pay counts 12 hours, not 18", async () => {
    const pay = await asExecutor<Pay>("SELECT bm.pay_compute($1,$2,$3::date,$3::date) v", [tenant, worker, day]);
    expect(pay.paid_seconds).toBe(String(12 * 3600));
    expect(pay.earned_minor).toBe("12000");
    expect(pay.days).toEqual([expect.objectContaining({ date: day, paid_seconds: String(12 * 3600) })]);
  });
  it("Hours counts 12 hours for the week, worked and paid", async () => {
    const week = await asExecutor<Week>("SELECT bm.hours_week_people($1,ARRAY[$2]::uuid[],'2026-11-23'::date) v", [tenant, worker]);
    const text = JSON.stringify(week);
    expect(text).toContain(`"paid_seconds":"${12 * 3600}"`);
    expect(text).not.toContain(`"paid_seconds":"${18 * 3600}"`);
    expect(text).not.toContain(`"worked_seconds":"${18 * 3600}"`);
  });
});
