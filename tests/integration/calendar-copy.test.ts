import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createLocation,
  createTenantFoundation,
  copyCalendarDrafts,
  discardCalendarDrafts,
  listPersonalSchedulePage,
  setCalendarDayNeed,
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
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Calendar copy tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);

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
const draft = (date: string, position: number, spot: number, who: string | null, sessionId = ownerSession, at = location) =>
  saveCalendarDraft(pool, { sessionId, locationId: at, date, position, spot, employeeLocationAssignmentId: who });
const publish = (items: readonly { date: string; position: number; spot: number }[] | null, acknowledge = false, at = location, sessionId = ownerSession) =>
  publishCalendar(pool, { sessionId, locationId: at, items, acknowledgeOverlaps: acknowledge, idempotencyKey: randomUUID() });
const view = (from: string, through: string, at = location) => listCalendar(pool, { sessionId: ownerSession, locationId: at, fromDate: from, throughDate: through });
const spot = async (date: string, position: number, n: number) => (await view(date, date)).days[0]?.shifts.find((s) => s.position === position)?.spots.find((s) => s.spot === n);
const invalid = { code: "BM422" };
let S = "", annSession = "";

const copy = (input: { sourceFrom: string; sourceDays: number; targetFrom: string; repeat: number }, sessionId = ownerSession) =>
  copyCalendarDrafts(pool, { sessionId, locationId: location, ...input });

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic calendar copy", legalEntityName: "Synthetic entity",
    locationName: "Synthetic copy station A", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `copy-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  locationB = (await createLocation(pool, { sessionId: ownerSession, legalEntityId: legalEntity, name: "Synthetic copy station B", type: "gas_station", timezone: "UTC",
    businessDayCutoff: "00:00", currency: "USD", pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" }, idempotencyKey: randomUUID() })).id;
  annSession = (await person("ann")).session;
  await person("bob");
  await person("cy");
  employeeSession = (await person("emp")).session;
  today = (await getCalendarPattern(pool, { sessionId: ownerSession, locationId: location, fromDate: "2030-01-01", throughDate: "2030-01-01" })).today;
  await setCalendarPattern(pool, { sessionId: ownerSession, locationId: location, effectiveFrom: today, shifts: patternShifts, expectedVersion: 0 });
  S = addDays(today, 3);
});

afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("D-45 bulk copy", () => {
  it("copies published people into drafts, repeated, skipping what cannot be drafted", async () => {
    await draft(S, 1, 1, rel("ann"));
    await draft(S, 1, 2, rel("bob"));
    await draft(addDays(S, 1), 2, 1, rel("cy"));
    await publish(null);
    // one target day needs only one morning person, so the second morning spot cannot be copied there
    await setCalendarDayNeed(pool, { sessionId: ownerSession, locationId: location, date: addDays(S, 7), position: 1, staffNeeded: 1, reason: null });
    const result = await copy({ sourceFrom: S, sourceDays: 7, targetFrom: addDays(S, 7), repeat: 2 });
    expect(result).toEqual({ copied: 5, kept_existing: 0, skipped: 1 });
    expect((await spot(addDays(S, 7), 1, 1))?.draft?.employee_location_assignment_id).toBe(rel("ann"));
    expect(await spot(addDays(S, 7), 1, 2)).toBeUndefined();
    expect((await spot(addDays(S, 15), 2, 1))?.draft?.employee_location_assignment_id).toBe(rel("cy"));
    expect((await spot(addDays(S, 14), 1, 2))?.draft?.employee_location_assignment_id).toBe(rel("bob"));
    expect((await view(addDays(S, 7), addDays(S, 20))).draft_count).toBe(5);
    // nothing is live from a copy
    expect((await spot(addDays(S, 7), 1, 1))?.published).toBeNull();
  });

  it("does not overwrite: a second copy leaves existing drafts alone", async () => {
    await draft(addDays(S, 7), 1, 1, rel("cy"));
    const result = await copy({ sourceFrom: S, sourceDays: 7, targetFrom: addDays(S, 7), repeat: 2 });
    expect(result.copied).toBe(0);
    expect(result.kept_existing).toBe(5);
    expect((await spot(addDays(S, 7), 1, 1))?.draft?.employee_location_assignment_id).toBe(rel("cy"));
  });

  it("uses drafts in the source range, and clearing drafts removes the copies", async () => {
    await draft(addDays(S, 2), 1, 1, rel("cy"));
    const result = await copy({ sourceFrom: addDays(S, 2), sourceDays: 1, targetFrom: addDays(S, 30), repeat: 1 });
    expect(result).toEqual({ copied: 1, kept_existing: 0, skipped: 0 });
    expect((await discardCalendarDrafts(pool, { sessionId: ownerSession, locationId: location, fromDate: addDays(S, 7), throughDate: addDays(S, 40), position: null, spot: null })).discarded).toBe(6);
    // only the source draft on S+2 is left (draft_count covers the whole location)
    expect((await view(addDays(S, 7), addDays(S, 40))).draft_count).toBe(1);
  });

  it("copied drafts publish like any other", async () => {
    await copy({ sourceFrom: S, sourceDays: 7, targetFrom: addDays(S, 7), repeat: 1 });
    const published = await publish(null);
    expect(published).toMatchObject({ status: "published" });
    expect((await spot(addDays(S, 7), 1, 1))?.published?.employee_location_assignment_id).toBe(rel("ann"));
    expect((await spot(S, 1, 1))?.published?.employee_location_assignment_id).toBe(rel("ann"));
  });

  it("an employee's own schedule shows the shifts published from the calendar", async () => {
    const page = await listPersonalSchedulePage(pool, { sessionId: annSession, limit: 50 });
    const dates = (page?.items ?? []).map((item) => item.localDate);
    expect(dates).toContain(S);
    expect(dates).toContain(addDays(S, 7));
    expect((page?.items ?? []).every((item) => item.locationId === location)).toBe(true);
  });

  it("refuses bad ranges and callers who cannot create schedules", async () => {
    await expect(copy({ sourceFrom: S, sourceDays: 7, targetFrom: addDays(S, 3), repeat: 1 })).rejects.toMatchObject(invalid);
    await expect(copy({ sourceFrom: S, sourceDays: 15, targetFrom: addDays(S, 20), repeat: 1 })).rejects.toMatchObject(invalid);
    await expect(copy({ sourceFrom: S, sourceDays: 7, targetFrom: addDays(S, 7), repeat: 14 })).rejects.toMatchObject(invalid);
    await expect(copy({ sourceFrom: S, sourceDays: 7, targetFrom: addDays(S, 7), repeat: 1 }, employeeSession)).rejects.toMatchObject({ code: "42501" });
  });

  it("writes an audit event", async () => {
    const rows = await inspect.query("SELECT 1 FROM bm.audit_events WHERE location_id=$1 AND action='schedule.calendar_drafts.copied'", [location]);
    expect(rows.rowCount).toBeGreaterThanOrEqual(3);
  });
});
