import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, applyLocationOperationsPreset, activateMyGuestAccess, assignLocation, createDatabasePool, createGuest, createTenantFoundation,
  endDueGuests, endGuest, getMyWorkClock, listGuests, provisionIdentity, provisionTenantPrimaryOwner, readGuestInvite, readGuestSchedule,
  readMyGuestAccess, redeemEnrollmentInvitation, resolvePolicyContext, setGuestDays, startWorkClock, type GuestDayInput
} from "@bm/database";

// Owner, 15 Nov 2026: guest employees (migration 146). A guest works at one location on picked days inside a period;
// access closes by itself at the end of the last work day.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
// Checks only: reads the tables directly.
const admin = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const worker_ = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", owner = "", manager = "", worker = "";
const today = new Date().toISOString().slice(0, 10);
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
const refused = (constraint: string) => expect.objectContaining({ constraint });

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function member(name: string, role: "manager" | "employee"): Promise<string> {
  const user = await provisionIdentity(pool, { email: `guest-${name.toLowerCase()}-${randomUUID()}@example.test`, name, emailVerified: true });
  const id = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: id, locationId: location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  if (role === "manager") await applyLocationOperationsPreset(pool, { sessionId: owner, locationId: location, membershipId: id, kind: "manager",
    includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  return session(user);
}
/** The guest opens the invite link, proves the email (one-time code) and accepts it. */
async function signUp(email: string, secret: string): Promise<{ userId: string; sessionId: string }> {
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [email]);
  const userId = user.rows[0]?.id ?? "";
  const sessionId = await session(userId);
  expect(await redeemEnrollmentInvitation(pool, sessionId, secret, randomUUID())).toMatchObject({ state: "redeemed" });
  expect(await activateMyGuestAccess(pool, sessionId)).toEqual({ guest: true });
  return { userId, sessionId };
}
const days = (list: readonly [number, string | null, string | null][]): GuestDayInput[] => list.map(([offset, start, end]) => ({ date: day(offset), start, end }));

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic guests",
    legalEntityName: "Synthetic entity", locationName: "Synthetic guest station", locationType: "gas_station", timezone: "UTC", currency: "USD",
    currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `guest-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  manager = await member("Manny", "manager");
  worker = await member("Wendy", "employee");
});
afterAll(async () => { await Promise.all([pool.end(), admin.end(), worker_.end()]); });

describe("guest employees", () => {
  const email = `guest-ali-${randomUUID()}@example.test`;
  let guestId = "", secret = "", guest = { userId: "", sessionId: "" };

  it("lets owners and managers add a guest with picked days inside a period, and nobody else", async () => {
    const input = { locationId: location, firstName: "Ali", lastName: "Hassan", email, periodFrom: day(0), periodTo: day(3),
      days: days([[0, null, null], [1, "06:00", "14:00"], [3, "22:00", "06:00"]]), hourlyRate: 15 };
    await expect(createGuest(pool, { ...input, sessionId: worker })).rejects.toEqual(refused("guest_access"));
    await expect(createGuest(pool, { ...input, sessionId: manager, days: days([[5, null, null]]) })).rejects.toEqual(refused("guest_day_outside"));
    await expect(createGuest(pool, { ...input, sessionId: manager, periodFrom: day(-1) })).rejects.toEqual(refused("guest_past"));
    const created = await createGuest(pool, { ...input, sessionId: manager });
    expect(created).toMatchObject({ status: "invited" });
    guestId = created.id; secret = created.secret ?? "";
    // The last day runs past midnight: access ends at 06:00 the morning after day 3.
    expect(new Date(created.ends_at).toISOString()).toBe(`${day(4)}T06:00:00.000Z`);
    await expect(createGuest(pool, { ...input, sessionId: owner })).rejects.toEqual(refused("guest_open"));
    const list = await listGuests(pool, { sessionId: owner, locationId: location });
    expect(list.items[0]).toMatchObject({ name: "Ali Hassan", status: "invited", hourly_rate: "15.0000" });
    expect(await readGuestInvite(pool, secret)).toMatchObject({ first_name: "Ali", location_name: "Synthetic guest station", days: [{ date: day(0) }, { date: day(1) }, { date: day(3) }] });
  });

  it("on sign-up the guest becomes an employee of that location, can clock in on a work day, and appears on the schedule", async () => {
    guest = await signUp(email, secret);
    const policy = await resolvePolicyContext(pool, guest.userId, { selectedTenantId: tenant });
    expect(policy.locations.map((item) => item.locationId)).toEqual([location]);
    expect(policy.grants.some((grant) => grant.feature === "operations" && grant.locationId === location && grant.actions.includes("create"))).toBe(true);
    const mine = await readMyGuestAccess(pool, guest.sessionId);
    expect(mine.guest).toMatchObject({ status: "active", location_name: "Synthetic guest station" });
    const coverage = await admin.query<{ id: string }>(`SELECT c.id FROM bm.temporary_coverage_grants c JOIN bm.employee_location_assignments e
      ON e.tenant_id = c.tenant_id AND e.id = c.employee_location_assignment_id JOIN bm.tenant_memberships m ON m.tenant_id = e.tenant_id AND m.id = e.employee_membership_id
      WHERE m.user_id = $1 AND c.status = 'active' ORDER BY c.starts_at`, [guest.userId]);
    expect(coverage.rows).toHaveLength(3);
    await startWorkClock(pool, { sessionId: guest.sessionId, locationId: location, kind: "coverage", sourceId: coverage.rows[0]?.id ?? "", startedAt: null });
    // Not a work day yet: the window for day 1 has not started.
    await expect(startWorkClock(pool, { sessionId: guest.sessionId, locationId: location, kind: "coverage", sourceId: coverage.rows[1]?.id ?? "", startedAt: null })).rejects.toBeDefined();
    const schedule = await readGuestSchedule(pool, { sessionId: worker, locationId: location, from: day(0), through: day(6) });
    expect(schedule.items.map((item) => [item.date, item.name, item.last_day])).toEqual([[day(0), "Ali Hassan", false], [day(1), "Ali Hassan", false], [day(3), "Ali Hassan", true]]);
  });

  it("changes the days, but a day that has started cannot be taken off", async () => {
    const now = (await listGuests(pool, { sessionId: owner, locationId: location })).items.find((item) => item.id === guestId);
    await expect(setGuestDays(pool, { sessionId: owner, locationId: location, guestId, expectedVersion: now?.version ?? 0, periodFrom: day(0), periodTo: day(5),
      days: days([[1, "06:00", "14:00"]]) })).rejects.toEqual(refused("guest_day_started"));
    const saved = await setGuestDays(pool, { sessionId: owner, locationId: location, guestId, expectedVersion: now?.version ?? 0, periodFrom: day(0), periodTo: day(5),
      days: days([[0, null, null], [1, "06:00", "14:00"], [5, null, null]]) });
    expect(new Date(saved.ends_at).toISOString()).toBe(`${day(6)}T00:00:00.000Z`);
    const after = (await listGuests(pool, { sessionId: owner, locationId: location })).items.find((item) => item.id === guestId);
    expect(after?.days.map((item) => item.date)).toEqual([day(0), day(1), day(5)]);
  });

  it("ending access signs the guest out, closes the open clock and keeps the record", async () => {
    await expect(endGuest(pool, { sessionId: worker, locationId: location, guestId })).rejects.toBeDefined();
    await endGuest(pool, { sessionId: manager, locationId: location, guestId });
    const sessions = await pool.query("SELECT 1 FROM bm_auth.sessions WHERE user_id = $1", [guest.userId]);
    expect(sessions.rowCount).toBe(0);
    expect((await resolvePolicyContext(pool, guest.userId)).pending).toBe(true);
    const ended = (await listGuests(pool, { sessionId: owner, locationId: location })).items.find((item) => item.id === guestId);
    expect(ended).toMatchObject({ status: "ended", end_reason: "early", clock_closed: true });
    const open = await admin.query("SELECT 1 FROM bm.work_clocks w JOIN bm.tenant_memberships m ON m.tenant_id = w.tenant_id AND m.id = w.membership_id WHERE m.user_id = $1 AND w.status = 'open'", [guest.userId]);
    expect(open.rowCount).toBe(0);
  });

  it("brings the same person back without a duplicate, and closes access by itself at the end time", async () => {
    const again = await createGuest(pool, { sessionId: owner, locationId: location, firstName: "Ali", lastName: "Hassan", email, periodFrom: day(0), periodTo: day(1),
      days: days([[0, null, null]]), hourlyRate: null });
    expect(again).toMatchObject({ status: "active", secret: null });
    const people = await admin.query("SELECT count(*)::int AS n FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id = m.user_id WHERE m.tenant_id = $1 AND u.email = $2", [tenant, email]);
    expect(people.rows[0]).toEqual({ n: 1 });
    const back = await session(guest.userId);
    expect((await getMyWorkClock(pool, { sessionId: back })).clock).toBeNull();
    // The end time passes.
    await admin.query("UPDATE bm.guest_passes SET starts_at = starts_at - interval '3 days', ends_at = clock_timestamp() - interval '1 minute' WHERE id = $1", [again.id]);
    expect((await endDueGuests(worker_)).ended).toBeGreaterThanOrEqual(1);
    const list = await listGuests(pool, { sessionId: owner, locationId: location });
    expect(list.items.find((item) => item.id === again.id)).toMatchObject({ status: "ended", end_reason: "time" });
    expect((await pool.query("SELECT 1 FROM bm_auth.sessions WHERE user_id = $1", [guest.userId])).rowCount).toBe(0);
  });

  it("refuses a guest whose email already belongs to the team", async () => {
    const teammate = await admin.query<{ email: string }>(`SELECT u.email FROM bm_auth.users u JOIN bm.tenant_memberships m ON m.user_id = u.id
      WHERE m.tenant_id = $1 AND u.name = 'Wendy'`, [tenant]);
    await expect(createGuest(pool, { sessionId: owner, locationId: location, firstName: "W", lastName: "X", email: teammate.rows[0]?.email ?? "",
      periodFrom: day(0), periodTo: day(1), days: days([[1, null, null]]), hourlyRate: null })).rejects.toEqual(refused("guest_team_member"));
  });
});
