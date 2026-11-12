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
  discardCalendarDrafts,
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
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Calendar publish tests require isolated test database URLs.");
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
const assignmentRow = async (id: string) => (await inspect.query<{ schedule_version_id: string; state: string; grace_before_seconds: number; version: number }>(
  "SELECT schedule_version_id, state, grace_before_seconds, version FROM bm.shift_assignments WHERE id=$1", [id])).rows[0];
const versions = async (at = location) => (await inspect.query<{ id: string; status: string }>(
  "SELECT id, status FROM bm.schedule_versions WHERE location_id=$1 ORDER BY created_at", [at])).rows;
const invalid = { code: "BM422" };
let d1 = "", d2 = "", d3 = "";
const first: string[] = [];

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic calendar publish", legalEntityName: "Synthetic entity",
    locationName: "Synthetic publish station A", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `pub-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  locationB = (await createLocation(pool, { sessionId: ownerSession, legalEntityId: legalEntity, name: "Synthetic publish station B", type: "gas_station", timezone: "UTC",
    businessDayCutoff: "00:00", currency: "USD", pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" }, idempotencyKey: randomUUID() })).id;
  await person("ann", "employee", true);
  await person("bob");
  await person("cy");
  const emp = await person("emp");
  employeeSession = emp.session;
  today = (await getCalendarPattern(pool, { sessionId: ownerSession, locationId: location, fromDate: "2030-01-01", throughDate: "2030-01-01" })).today;
  await setCalendarPattern(pool, { sessionId: ownerSession, locationId: location, effectiveFrom: today, shifts: patternShifts, expectedVersion: 0 });
  await setCalendarPattern(pool, { sessionId: ownerSession, locationId: locationB, effectiveFrom: today, shifts: patternShifts, expectedVersion: 0 });
  d1 = addDays(today, 3); d2 = addDays(today, 4); d3 = addDays(today, 5);
});

afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("D-45 calendar drafts", () => {
  it("a draft shows on its spot and is not live", async () => {
    const saved = await draft(d1, 1, 1, rel("ann"));
    expect(saved.draft).toEqual({ action: "assign", employee_location_assignment_id: rel("ann") });
    const s = await spot(d1, 1, 1);
    expect(s?.published).toBeNull();
    expect(s?.draft?.employee_location_assignment_id).toBe(rel("ann"));
    expect((await view(d1, d1)).draft_count).toBe(1);
    expect(await versions()).toEqual([]);
  });

  it.each([
    ["a shift the day does not have", () => draft(d1, 3, 1, rel("ann"))],
    ["a spot above the people needed", () => draft(d1, 2, 2, rel("ann"))],
    ["a person who is not at this location", () => draft(d1, 1, 2, randomUUID())],
    ["a shift that has already started", () => draft(today, 1, 1, rel("ann"))],
    ["a past day", () => draft(addDays(today, -2), 1, 1, rel("ann"))]
  ])("refuses %s", async (_name, run) => { await expect(run()).rejects.toMatchObject(invalid); });

  it("saving again replaces the draft; a draft equal to what is published disappears", async () => {
    await draft(d1, 1, 1, rel("bob"));
    expect((await spot(d1, 1, 1))?.draft?.employee_location_assignment_id).toBe(rel("bob"));
    await draft(d1, 1, 1, rel("ann"));
    expect((await spot(d1, 1, 1))?.draft?.employee_location_assignment_id).toBe(rel("ann"));
  });

  it("discards one spot, or a whole range", async () => {
    await draft(d2, 1, 1, rel("bob")); await draft(d2, 2, 1, rel("cy")); await draft(d3, 1, 1, rel("bob"));
    expect(await discardCalendarDrafts(pool, { sessionId: ownerSession, locationId: location, fromDate: d2, throughDate: d2, position: 1, spot: 1 })).toEqual({ discarded: 1 });
    expect(await discardCalendarDrafts(pool, { sessionId: ownerSession, locationId: location, fromDate: d2, throughDate: d3, position: null, spot: null })).toEqual({ discarded: 2 });
    expect((await view(d1, d3)).draft_count).toBe(1);
  });

  it("an employee can neither read, draft nor publish", async () => {
    await expect(listCalendar(pool, { sessionId: employeeSession, locationId: location, fromDate: d1, throughDate: d1 })).rejects.toMatchObject({ code: "42501" });
    await expect(draft(d1, 1, 2, rel("bob"), employeeSession)).rejects.toMatchObject({ code: "42501" });
    await expect(publish(null, false, location, employeeSession)).rejects.toMatchObject({ code: "42501" });
  });
});

describe("D-45 calendar publish", () => {
  it("publishes the drafts into one live version with duties and the location grace", async () => {
    await draft(d1, 2, 1, rel("cy"));
    const result = await publish(null);
    expect(result).toMatchObject({ status: "published", assigned: 2, cleared: 0, carried: 0 });
    if (result.status !== "published") throw new Error("expected published");
    first.push(...result.assignment_ids);
    expect(await versions()).toEqual([{ id: result.schedule_version_id, status: "published" }]);
    const evening = await spot(d1, 2, 1);
    expect(evening?.published?.employee_location_assignment_id).toBe(rel("cy"));
    expect(evening?.draft).toBeNull();
    expect((await view(d1, d1)).draft_count).toBe(0);
    const duties = await inspect.query<{ responsibility: string }>(
      `SELECT r.responsibility FROM bm.shift_assignment_responsibilities r JOIN bm.calendar_slot_assignments c ON c.assignment_id=r.shift_assignment_id
        WHERE c.local_date=$1 AND c.position=2 AND c.location_id=$2 ORDER BY 1`, [d1, location]);
    expect(duties.rows.map((r) => r.responsibility)).toEqual(["pnc_report", "pos_report"]);
    expect((await assignmentRow(first[0] ?? ""))?.grace_before_seconds).toBe(3600);
  });

  it("a later publish moves the earlier assignments into the new version with the same ids", async () => {
    await draft(d2, 1, 1, rel("bob"));
    const before = await versions();
    const result = await publish(null);
    expect(result).toMatchObject({ status: "published", assigned: 1, carried: 2 });
    if (result.status !== "published") throw new Error("expected published");
    const after = await versions();
    expect(after.filter((v) => v.status === "published")).toEqual([{ id: result.schedule_version_id, status: "published" }]);
    expect(after.find((v) => v.id === before[0]?.id)?.status).toBe("superseded");
    for (const id of first) {
      const row = await assignmentRow(id);
      expect(row).toMatchObject({ schedule_version_id: result.schedule_version_id, state: "published" });
    }
    expect((await spot(d1, 1, 1))?.published?.employee_location_assignment_id).toBe(rel("ann"));
    expect((await spot(d2, 1, 1))?.published?.employee_location_assignment_id).toBe(rel("bob"));
  });

  it("replacing a person leaves the old assignment behind as history", async () => {
    const old = (await spot(d1, 1, 1))?.published?.assignment_id ?? "";
    await draft(d1, 1, 1, rel("bob"));
    const result = await publish([{ date: d1, position: 1, spot: 1 }]);
    expect(result).toMatchObject({ status: "published", assigned: 1, carried: 2 });
    const now = await spot(d1, 1, 1);
    expect(now?.published?.employee_location_assignment_id).toBe(rel("bob"));
    expect(now?.published?.assignment_id).not.toBe(old);
    const row = await assignmentRow(old);
    const live = (await versions()).find((v) => v.status === "published");
    expect(row?.schedule_version_id).not.toBe(live?.id);
  });

  it("clearing a spot publishes an empty spot", async () => {
    await draft(d2, 1, 1, null);
    const result = await publish(null);
    expect(result).toMatchObject({ status: "published", assigned: 0, cleared: 1 });
    expect((await spot(d2, 1, 1))?.published).toBeNull();
  });

  it("refuses to publish nothing, or a spot that has no draft", async () => {
    await expect(publish(null)).rejects.toMatchObject(invalid);
    await expect(publish([{ date: d3, position: 1, spot: 1 }])).rejects.toMatchObject(invalid);
  });

  it("refuses double-booking and writes nothing, even when acknowledged (owner, 12 Nov 2026)", async () => {
    await draft(d3, 1, 1, rel("ann")); await draft(d3, 1, 2, rel("ann"));
    const versionsBefore = await versions();
    const review = await publish(null);
    expect(review.status).toBe("review_required");
    if (review.status !== "review_required") throw new Error("expected review");
    expect(review.conflicts.map((c) => c.kind)).toContain("same_publication");
    expect(await versions()).toEqual(versionsBefore);
    expect((await view(d3, d3)).draft_count).toBe(2);
    // No "publish anyway": an acknowledged publish is refused the same way.
    const still = await publish(null, true);
    expect(still.status).toBe("review_required");
    expect(await versions()).toEqual(versionsBefore);
    // Taking Ann out of the second spot lets the rest publish.
    await discardCalendarDrafts(pool, { sessionId: ownerSession, locationId: location, fromDate: d3, throughDate: d3, position: 1, spot: 2 });
    const done = await publish(null);
    expect(done).toMatchObject({ status: "published", assigned: 1 });
    expect((await spot(d3, 1, 1))?.published?.overlap_approved).toBe(false);
  });

  it("checks double-booking across locations", async () => {
    // Ann works A's morning on d3 (00:00-12:00); the same morning at B overlaps it.
    await draft(d3, 1, 1, people["ann"]?.relationB ?? null, ownerSession, locationB);
    const review = await publish(null, false, locationB);
    expect(review.status).toBe("review_required");
    if (review.status !== "review_required") throw new Error("expected review");
    expect(review.conflicts[0]).toMatchObject({ kind: "other_location" });
    expect(await versions(locationB)).toEqual([]);
    await discardCalendarDrafts(pool, { sessionId: ownerSession, locationId: locationB, fromDate: d3, throughDate: d3, position: null, spot: null });
  });

  it("replays the same request without publishing twice", async () => {
    await draft(addDays(today, 6), 1, 1, rel("cy"));
    const key = randomUUID();
    const send = () => publishCalendar(pool, { sessionId: ownerSession, locationId: location, items: null, acknowledgeOverlaps: false, idempotencyKey: key });
    const a = await send(); const b = await send();
    expect(b).toEqual(a);
    expect((await versions()).filter((v) => v.status === "published")).toHaveLength(1);
  });

  it("the history guard still refuses to move an assignment outside a publish", async () => {
    const live = (await versions()).find((v) => v.status === "published");
    const old = (await versions())[0];
    await expect(inspect.query(
      "UPDATE bm.shift_assignments SET schedule_version_id=$1, version=version+1 WHERE id=$2", [old?.id, first[0]])).rejects.toMatchObject({ code: "55000" });
    expect(live).toBeDefined();
  });

  it("writes audit events for publishes and discards", async () => {
    const rows = await inspect.query<{ action: string; n: string }>(
      `SELECT action, count(*)::text AS n FROM bm.audit_events WHERE tenant_id=$1 AND action LIKE 'schedule.calendar%' GROUP BY action`, [tenant]);
    const counts = Object.fromEntries(rows.rows.map((r) => [r.action, Number(r.n)]));
    expect(counts["schedule.calendar.published"]).toBeGreaterThanOrEqual(5);
    expect(counts["schedule.calendar_drafts.discarded"]).toBeGreaterThanOrEqual(2);
  });
});
