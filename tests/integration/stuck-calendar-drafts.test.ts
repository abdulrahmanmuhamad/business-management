import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, changeMembership, createDatabasePool, createTenantFoundation, getCalendarPattern, listCalendar,
  provisionIdentity, provisionTenantPrimaryOwner, publishCalendar, saveCalendarDraft, setCalendarPattern
} from "@bm/database";

// Migration 290 (owner, 30 Dec 2026): Liberty could not publish. Three November days had been drafted for someone and never
// published; the person was then revoked and the days passed. "Publish all" sends every draft of the location, so those
// three stopped every later publish, and a day that has passed has no Discard button.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", membership = "", worker = "", other = "";
const DAY = 86_400_000;
const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
const past = [day(-40), day(-39), day(-38)], next = day(2), later = day(3);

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
async function version(id: string) {
  return (await inspect.query<{ version: number }>("SELECT version FROM bm.tenant_memberships WHERE id=$1", [id])).rows[0]?.version ?? 0;
}
const draft = (date: string, who: string | null) => saveCalendarDraft(pool, { sessionId: ownerSession, locationId: location, date, position: 1, spot: 1, employeeLocationAssignmentId: who });
const publish = (items: readonly { date: string; position: number; spot: number }[] | null) =>
  publishCalendar(pool, { sessionId: ownerSession, locationId: location, items, acknowledgeOverlaps: false, idempotencyKey: randomUUID() });
const view = (date: string) => listCalendar(pool, { sessionId: ownerSession, locationId: location, fromDate: date, throughDate: date });
const spotOn = async (date: string) => (await view(date)).days[0]?.shifts[0]?.spots[0];
/** A draft whose day has gone by cannot be made through the app, so it is written as time would have left it. */
const oldDraft = (date: string, who: string) => inspect.query(
  `INSERT INTO bm.calendar_drafts (tenant_id, location_id, local_date, position, spot, action, employee_location_assignment_id, updated_by_actor_id)
   VALUES ($1,$2,$3,1,1,'assign',$4,$5)`, [tenant, location, date, who, ownerUser]);
const draftDays = async () => (await inspect.query<{ day: string }>(
  "SELECT local_date::text AS day FROM bm.calendar_drafts WHERE location_id=$1 ORDER BY 1", [location])).rows.map((row) => row.day);
const dropped = async () => (await inspect.query<{ details: { reason: string; drafts: { date: string; employee_location_assignment_id: string }[] } }>(
  "SELECT details FROM bm.audit_events WHERE tenant_id=$1 AND action='schedule.calendar_drafts.dropped' ORDER BY recorded_at", [tenant])).rows.map((row) => row.details);

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic stuck drafts", legalEntityName: "Synthetic entity",
    locationName: "Synthetic stuck station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `stuck-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  const a = await person("revoked"), b = await person("colleague");
  membership = a.id; worker = a.relation; other = b.relation;
  const today = (await getCalendarPattern(pool, { sessionId: ownerSession, locationId: location, fromDate: day(0), throughDate: day(0) })).today;
  await setCalendarPattern(pool, { sessionId: ownerSession, locationId: location, effectiveFrom: today, expectedVersion: 0,
    shifts: [{ label: "Day", start: "06:00", end: "18:00", staff_needed: 1, duties: [] }] });
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("drafts that can never be published do not stop the schedule", () => {
  it("a revoked person's drafts leave with them, and the spot opens", async () => {
    await draft(next, worker);
    await draft(later, other);
    await changeMembership(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: membership, role: "employee", status: "revoked",
      expectedVersion: await version(membership), idempotencyKey: randomUUID() });
    expect(await draftDays()).toEqual([later]);
    expect(await spotOn(next)).toMatchObject({ published: null, draft: null });
    expect(await dropped()).toMatchObject([{ reason: "person_not_active", drafts: [{ date: next, employee_location_assignment_id: worker }] }]);
  });

  it("days that passed unpublished are not counted or offered, and Publish all works past them", async () => {
    for (const date of past) await oldDraft(date, worker);
    expect((await view(later)).draft_count).toBe(1);
    const result = await publish(null);
    expect(result).toMatchObject({ status: "published", assigned: 1, cleared: 0, dropped: 3 });
    expect((await spotOn(later))?.published?.employee_location_assignment_id).toBe(other);
    expect(await draftDays()).toEqual([]);
    expect((await dropped()).at(-1)).toMatchObject({ reason: "cannot_be_published", drafts: past.map((date) => ({ date, employee_location_assignment_id: worker })) });
    // Nothing was put on the schedule for the days that passed.
    const shifts = await inspect.query("SELECT 1 FROM bm.shift_assignments WHERE location_id=$1 AND local_assignment_date = ANY($2::date[])", [location, past]);
    expect(shifts.rowCount).toBe(0);
  });

  it("an active person's day that passed is dropped the same way; a day chosen by hand is still refused", async () => {
    await oldDraft(day(-1), other);
    await draft(next, other);
    await expect(publish([{ date: day(-1), position: 1, spot: 1 }])).rejects.toMatchObject({ code: "BM422" });
    expect(await publish([{ date: next, position: 1, spot: 1 }])).toMatchObject({ status: "published", assigned: 1, dropped: 0 });
    expect(await draftDays()).toEqual([day(-1)]);
    await draft(later, null);
    expect(await publish(null)).toMatchObject({ status: "published", cleared: 1, dropped: 1 });
    expect(await draftDays()).toEqual([]);
  });

  it("only old drafts left is still nothing to publish", async () => {
    await oldDraft(day(-1), other);
    expect((await view(next)).draft_count).toBe(0);
    await expect(publish(null)).rejects.toMatchObject({ code: "BM422" });
  });
});
