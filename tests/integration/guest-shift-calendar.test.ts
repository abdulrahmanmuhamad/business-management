import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activateMyGuestAccess, createDatabasePool, createGuest, createTenantFoundation, getCalendarPattern, provisionIdentity,
  provisionTenantPrimaryOwner, publishCalendar, redeemEnrollmentInvitation, saveCalendarDraft, setCalendarPattern
} from "@bm/database";

// Owner, 12 Dec 2026 (migration 263): a guest's own work-day window is not a double booking. Putting the guest on a shift
// on one of their work days used to stop the publish with "is already covering this time", while the guest's own page
// showed no shift.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Guest shift tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), admin = createDatabasePool(migrationUrl);
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", owner = "", today = "", relation = "";
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
const publish = (date: string) => publishCalendar(pool, { sessionId: owner, locationId: location, items: [{ date, position: 1, spot: 1 }],
  acknowledgeOverlaps: false, idempotencyKey: randomUUID() });

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic guest shifts",
    legalEntityName: "Synthetic entity", locationName: "Synthetic guest shift station", locationType: "gas_station", timezone: "UTC", currency: "USD",
    currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `gshift-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  today = (await getCalendarPattern(pool, { sessionId: owner, locationId: location, fromDate: "2030-01-01", throughDate: "2030-01-01" })).today;
  await setCalendarPattern(pool, { sessionId: owner, locationId: location, effectiveFrom: today, expectedVersion: 0,
    shifts: [{ label: "Morning", start: "06:00", end: "14:00", staff_needed: 1, duties: [] }] });

  // The guest works whole days on today+3 and today+4 and has signed up.
  const email = `gshift-guest-${randomUUID()}@example.test`;
  const created = await createGuest(pool, { sessionId: owner, locationId: location, firstName: "Gus", lastName: "Guest", email,
    periodFrom: today, periodTo: addDays(today, 6), days: [{ date: addDays(today, 3), start: null, end: null }, { date: addDays(today, 4), start: null, end: null }],
    hourlyRate: 15 });
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [email]);
  const guestSession = await session(user.rows[0]?.id ?? "");
  expect(await redeemEnrollmentInvitation(pool, guestSession, created.secret ?? "", randomUUID())).toMatchObject({ state: "redeemed" });
  expect(await activateMyGuestAccess(pool, guestSession)).toEqual({ guest: true });
  relation = (await admin.query<{ assignment_id: string }>("SELECT assignment_id FROM bm.guest_passes WHERE id = $1", [created.id])).rows[0]?.assignment_id ?? "";
  expect(relation).not.toBe("");
});
afterAll(async () => { await Promise.all([pool.end(), admin.end()]); });

describe("guests on the shift calendar", () => {
  it("puts a guest on a shift on one of their work days", async () => {
    const date = addDays(today, 3);
    await saveCalendarDraft(pool, { sessionId: owner, locationId: location, date, position: 1, spot: 1, employeeLocationAssignmentId: relation });
    expect(await publish(date)).toMatchObject({ status: "published", assigned: 1 });
    // The guest now has a real, published shift (what their own page lists).
    const shifts = await admin.query("SELECT 1 FROM bm.shift_assignments WHERE tenant_id = $1 AND employee_location_assignment_id = $2 AND state = 'published' AND local_assignment_date = $3",
      [tenant, relation, date]);
    expect(shifts.rowCount).toBe(1);
  });

  it("still stops the publish for any other coverage window of the same person", async () => {
    const date = addDays(today, 4);
    await admin.query(`INSERT INTO bm.temporary_coverage_grants (tenant_id, id, location_id, employee_location_assignment_id, starts_at, ends_at, allowed_actions, reason, approved_by_actor_id)
      VALUES ($1, gen_random_uuid(), $2, $3, $4::date + time '07:00', $4::date + time '09:00', ARRAY['view'], 'Covering for a colleague', $5)`, [tenant, location, relation, date, ownerUser]);
    await saveCalendarDraft(pool, { sessionId: owner, locationId: location, date, position: 1, spot: 1, employeeLocationAssignmentId: relation });
    const result = await publish(date);
    expect(result).toMatchObject({ status: "review_required" });
    expect((result as { conflicts: { kind: string }[] }).conflicts.map((item) => item.kind)).toEqual(["coverage"]);
  });
});
