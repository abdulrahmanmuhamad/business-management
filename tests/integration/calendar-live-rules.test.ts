import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  applyScheduleOverride,
  createScheduleVersion,
  listCalendar,
  assignLocation,
  createDatabasePool,
  createTenantFoundation,
  getCalendarPattern,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishCalendar,
  saveCalendarDraft,
  setCalendarPattern,
  setLocationShiftAccess
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Calendar live-rule tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);

const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerSession = "", today = "";
let ownerUser = "";
const people: Record<string, { relation: string; relationB?: string }> = {};
const members: Record<string, { user: string; member: string }> = {};

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function person(label: string) {
  const user = await provisionIdentity(pool, { email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  people[label] = { relation };
  members[label] = { user, member };
}
const rel = (name: string): string => { const found = people[name]; if (found === undefined) throw new Error(`no ${name}`); return found.relation; };
const addDays = (iso: string, days: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

const draft = (date: string, position: number, spot: number, who: string) =>
  saveCalendarDraft(pool, { sessionId: ownerSession, locationId: location, date, position, spot, employeeLocationAssignmentId: who });
const publish = () => publishCalendar(pool, { sessionId: ownerSession, locationId: location, items: null, acknowledgeOverlaps: false, idempotencyKey: randomUUID() });
const at = (date: string, time: string) => `${date}T${time}:00Z`;
const who = (name: string) => { const m = members[name]; if (m === undefined) throw new Error(`no ${name}`); return m; };
const dutyLive = async (name: string, duty: string, instant: string) => (await inspect.query<{ live: boolean }>(
  "SELECT bm.employee_report_duty_live($1,$2,$3,$4,$5::timestamptz) AS live", [tenant, location, who(name).user, duty, instant])).rows[0]?.live;
const gateBlocks = async (name: string, instant: string) => (await inspect.query<{ blocks: boolean }>(
  "SELECT bm.employee_shift_gate_blocks($1,$2,'employee',NULL,$3,'create',$4::timestamptz) AS blocks", [tenant, who(name).member, location, instant])).rows[0]?.blocks;
let d = "";

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic calendar live rules", legalEntityName: "Synthetic entity",
    locationName: "Synthetic live-rule station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `live-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  await person("ann");
  await person("bob");
  today = (await getCalendarPattern(pool, { sessionId: ownerSession, locationId: location, fromDate: "2030-01-01", throughDate: "2030-01-01" })).today;
  await setCalendarPattern(pool, { sessionId: ownerSession, locationId: location, effectiveFrom: today, expectedVersion: 0, shifts: [
    { label: "Morning", start: "00:00", end: "12:00", staff_needed: 1, duties: [] },
    { label: "Evening", start: "12:00", end: "00:00", staff_needed: 1, duties: ["pos_report", "pnc_report"] }
  ] });
  d = addDays(today, 3);
  await draft(d, 1, 1, rel("ann"));
  await draft(d, 2, 1, rel("bob"));
  expect(await publish()).toMatchObject({ status: "published" });
});

afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("D-45 calendar shifts drive the Phase 2 live rules", () => {
  it("report duty follows the calendar shift's duties and the 60-minute grace", async () => {
    expect(await dutyLive("bob", "pos_report", at(d, "18:00"))).toBe(true);
    expect(await dutyLive("bob", "pnc_report", at(d, "18:00"))).toBe(true);
    expect(await dutyLive("bob", "pos_report", at(addDays(d, 1), "00:30"))).toBe(true);
    expect(await dutyLive("bob", "pos_report", at(addDays(d, 1), "01:30"))).toBe(false);
    expect(await dutyLive("ann", "pos_report", at(d, "06:00"))).toBe(false);
  });

  it("duties stay with the shift after a later publish carries it into a new version", async () => {
    await draft(addDays(d, 1), 1, 1, rel("ann"));
    expect(await publish()).toMatchObject({ status: "published", carried: 2 });
    expect(await dutyLive("bob", "pos_report", at(d, "18:00"))).toBe(true);
  });

  it("with shift-only entry on, the gate opens on a calendar shift and closes off it", async () => {
    await setLocationShiftAccess(pool, { sessionId: ownerSession, locationId: location, shiftOnly: true, graceMinutes: 60, expectedVersion: 0 });
    expect(await gateBlocks("bob", at(d, "18:00"))).toBe(false);
    expect(await gateBlocks("bob", at(d, "08:00"))).toBe(true);
    expect(await gateBlocks("ann", at(d, "08:00"))).toBe(false);
  });

  it("an override on a calendar shift keeps the spot filled by the new person", async () => {
    const before = (await listCalendar(pool, { sessionId: ownerSession, locationId: location, fromDate: d, throughDate: d })).days[0]?.shifts.find((x) => x.position === 2)?.spots[0];
    const target = before?.published?.assignment_id ?? "";
    const row = (await inspect.query<{ version: number; local_start_at: string; local_end_at: string; resolved_start_at: Date; resolved_end_at: Date; start_utc_offset_seconds: number; end_utc_offset_seconds: number; sv: number }>(
      `SELECT a.version, a.local_start_at::text, a.local_end_at::text, a.resolved_start_at, a.resolved_end_at, a.start_utc_offset_seconds, a.end_utc_offset_seconds, v.version AS sv
         FROM bm.shift_assignments a JOIN bm.schedule_versions v ON v.id = a.schedule_version_id WHERE a.id = $1`, [target])).rows[0];
    if (row === undefined) throw new Error("no assignment");
    const result = await applyScheduleOverride(pool, { sessionId: ownerSession, targetAssignmentId: target, expectedTargetVersion: row.version, expectedScheduleVersion: row.sv,
      replacement: { employeeLocationId: rel("ann"), localStartAt: row.local_start_at.replace(" ", "T"), localEndAt: row.local_end_at.replace(" ", "T"),
        resolvedStartAt: row.resolved_start_at.toISOString(), resolvedEndAt: row.resolved_end_at.toISOString(),
        startUtcOffsetSeconds: row.start_utc_offset_seconds, endUtcOffsetSeconds: row.end_utc_offset_seconds,
        responsibilities: ["pnc_report", "pos_report"], overlapApproved: false }, reason: "Synthetic swap", idempotencyKey: randomUUID() });
    const after = (await listCalendar(pool, { sessionId: ownerSession, locationId: location, fromDate: d, throughDate: d })).days[0];
    const spotAfter = after?.shifts.find((x) => x.position === 2)?.spots[0];
    expect(spotAfter?.published?.assignment_id).toBe(result.resultingAssignmentId);
    expect(spotAfter?.published?.employee_location_assignment_id).toBe(rel("ann"));
    expect(after?.unmanaged).toEqual([]);
  });

  it("the retired template builder cannot start a schedule at a location that uses the calendar", async () => {
    await expect(createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Old builder draft", idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ code: "BM422", message: expect.stringContaining("shift calendar") });
    // the calendar itself still publishes
    await draft(addDays(d, 2), 1, 1, rel("bob"));
    expect(await publish()).toMatchObject({ status: "published" });
  });

  it("a calendar publish names the publisher on its schedule event, so the change notice can be routed", async () => {
    const rows = (await inspect.query<{ actor: { id: string; kind: string } | null }>(
      "SELECT actor FROM bm.outbox_events WHERE location_id=$1 AND event_type='schedule.published.v1'", [location])).rows;
    // three calendar publishes in this file; the override's own event keeps its existing (audit-based) attribution
    expect(rows.filter((row) => row.actor?.id === ownerUser && row.actor.kind === "user").length).toBe(3);
  });
});
