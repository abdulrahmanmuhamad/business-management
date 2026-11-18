import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createTenantFoundation,
  readCalendarAutocopy,
  setCalendarAutocopy,
  runCalendarAutocopy,
  listPersonalNotifications,
  getCalendarPattern,
  listCalendar,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishCalendar,
  saveCalendarDraft,
  setCalendarPattern,
  type CalendarShiftInput
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Calendar autocopy tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const workerPool = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");

const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let locationB = "", ownerSession = "", employeeSession = "", today = "";
let ownerUser = "";
const people: Record<string, { relation: string; relationB?: string }> = {};

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function person(label: string, role: "employee" | "manager" = "employee", alsoAtB = false) {
  const user = await provisionIdentity(pool, { email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  const relationB = alsoAtB
    ? await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: locationB, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() })
    : undefined;
  people[label] = relationB === undefined ? { relation } : { relation, relationB };
  return { user, member, relation, session: await session(user) };
}
const rel = (name: string): string => { const found = people[name]; if (found === undefined) throw new Error(`no ${name}`); return found.relation; };
const addDays = (iso: string, days: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

const patternShifts: readonly CalendarShiftInput[] = [
  { label: "Morning", start: "00:00", end: "12:00", staff_needed: 2, duties: [] },
  { label: "Evening", start: "12:00", end: "00:00", staff_needed: 1, duties: ["pos_report", "pnc_report"] }
];
const draft = (date: string, position: number, spot: number, who: string | null) =>
  saveCalendarDraft(pool, { sessionId: ownerSession, locationId: location, date, position, spot, employeeLocationAssignmentId: who });
const publishAll = () => publishCalendar(pool, { sessionId: ownerSession, locationId: location, items: null, acknowledgeOverlaps: false, idempotencyKey: randomUUID() });
const view = (from: string, through: string) => listCalendar(pool, { sessionId: ownerSession, locationId: location, fromDate: from, throughDate: through });
const spot = async (date: string, position: number, n: number) => (await view(date, date)).days[0]?.shifts.find((s) => s.position === position)?.spots.find((s) => s.spot === n);
const notices = async () => (await listPersonalNotifications(pool, { sessionId: ownerSession })).items.filter((item) => item.kind === "schedule_autocopy");
let monday1 = "";
// The worker copies every business in the database at once; count only this test's business so other suites'
// published weeks (calendar-copy runs in the same database) cannot change the result.
async function copiedHere(asOf: string): Promise<number> {
  const count = async () => Number((await inspect.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM bm.calendar_autocopy_runs WHERE tenant_id = $1 AND outcome = 'copied'", [tenant])).rows[0]?.n ?? 0);
  const before = await count();
  await runCalendarAutocopy(workerPool, asOf);
  return (await count()) - before;
}

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic calendar autocopy", legalEntityName: "Synthetic entity",
    locationName: "Synthetic autocopy station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `ac-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  locationB = location;
  await person("ann"); await person("bob"); await person("cy");
  employeeSession = (await person("emp")).session;
  today = (await getCalendarPattern(pool, { sessionId: ownerSession, locationId: location, fromDate: "2030-01-01", throughDate: "2030-01-01" })).today;
  await setCalendarPattern(pool, { sessionId: ownerSession, locationId: location, effectiveFrom: today, shifts: patternShifts, expectedVersion: 0 });
  // The first Monday at least 8 days away; the week after it is the one that gets filled.
  const d = new Date(Date.parse(`${addDays(today, 8)}T00:00:00Z`));
  monday1 = addDays(addDays(today, 8), (8 - (d.getUTCDay() || 7)) % 7);
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), workerPool.end()]); });
const fridayBefore = (monday: string) => `${addDays(monday, -3)}T12:00:00Z`;

describe("automatic copy of last week", () => {
  it("is on by default, and an owner can turn it off and on", async () => {
    expect((await readCalendarAutocopy(pool, { sessionId: ownerSession, locationId: location })).enabled).toBe(true);
    await expect(readCalendarAutocopy(pool, { sessionId: employeeSession, locationId: location })).rejects.toMatchObject({ code: "42501" });
  });

  it("copies last week into an empty coming week on Friday, publishes it, skips people who left, once only", async () => {
    await draft(monday1, 1, 1, rel("ann"));
    await draft(monday1, 1, 2, rel("bob"));
    await draft(addDays(monday1, 1), 2, 1, rel("cy"));
    await publishAll();
    // cy stops working at this location before the coming week starts
    await inspect.query("UPDATE bm.employee_location_assignments SET active_until = $2 WHERE id = $1", [rel("cy"), addDays(monday1, 6)]);
    const week2 = addDays(monday1, 7);
    expect(await copiedHere(`${addDays(week2, -4)}T12:00:00Z`)).toBe(0);   // Thursday: too early
    expect(await copiedHere(fridayBefore(week2))).toBe(1);
    expect((await spot(week2, 1, 1))?.published?.employee_location_assignment_id).toBe(rel("ann"));
    expect((await spot(week2, 1, 2))?.published?.employee_location_assignment_id).toBe(rel("bob"));
    expect((await spot(addDays(week2, 1), 2, 1))?.published).toBeNull();   // cy's spot stays empty
    expect(await copiedHere(`${addDays(week2, -2)}T08:00:00Z`)).toBe(0);   // already done for this week
    expect((await notices()).length).toBeGreaterThan(0);
    const run = await inspect.query("SELECT outcome, copied, skipped FROM bm.calendar_autocopy_runs WHERE tenant_id = $1 AND week_start = $2", [tenant, week2]);
    expect(run.rows[0]).toMatchObject({ outcome: "copied", copied: 2, skipped: 1 });
    expect((await readCalendarAutocopy(pool, { sessionId: ownerSession, locationId: location })).last?.copied).toBe(2);
  });

  it("leaves a week alone when the manager already started it, and when the switch is off", async () => {
    const week3 = addDays(monday1, 14), week4 = addDays(monday1, 21);
    await draft(addDays(week3, 2), 1, 1, rel("bob"));
    expect(await copiedHere(fridayBefore(week3))).toBe(0);
    expect((await spot(week3, 1, 1))?.published).toBeNull();
    await publishAll();   // the manager's own week 3 goes live; week 4 is empty
    await setCalendarAutocopy(pool, { sessionId: ownerSession, locationId: location, enabled: false });
    expect((await readCalendarAutocopy(pool, { sessionId: ownerSession, locationId: location })).enabled).toBe(false);
    expect(await copiedHere(fridayBefore(week4))).toBe(0);
    await setCalendarAutocopy(pool, { sessionId: ownerSession, locationId: location, enabled: true });
    expect(await copiedHere(fridayBefore(week4))).toBe(1);
    expect((await spot(addDays(week4, 2), 1, 1))?.published?.employee_location_assignment_id).toBe(rel("bob"));
  });
});
