import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createLocation,
  createScheduleVersion,
  createTenantFoundation,
  endDuplicateLocationRecord,
  discoverLocationOptions,
  getCalendarPattern,
  listCalendar,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishCalendar,
  publishScheduleVersion,
  removeShiftAssignment,
  saveCalendarDraft,
  setCalendarPattern
} from "@bm/database";

// Owner report, 12 Nov 2026: one employee had two work records at one location and two copies of every night
// shift, so report uploads could not tell which shift was his and the duplicates could not be removed.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Station fix tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);

const tenant = randomUUID(), legalEntity = randomUUID(), calendarLocation = randomUUID();
let builderLocation = "", ownerUser = "", ownerSession = "", today = "", tomorrow = "";
const people: Record<string, { member: string; relation: string; builderRelation: string; session: string }> = {};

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
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: calendarLocation, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  const builderRelation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: builderLocation, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  people[label] = { member, relation, builderRelation, session: await session(user) };
}
const who = (label: string) => { const found = people[label]; if (found === undefined) throw new Error(`no ${label}`); return found; };
const addDays = (iso: string, days: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const shift = (relation: string, date: string, start: string, end: string) => ({
  employeeLocationId: relation, localDate: date, localStartAt: `${date}T${start}:00`, localEndAt: `${date}T${end}:00`,
  resolvedStartAt: `${date}T${start}:00Z`, resolvedEndAt: `${date}T${end}:00Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0,
  responsibilities: ["operations"], overlapApproved: true
});
async function builderPublish(assignments: ReturnType<typeof shift>[]) {
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: builderLocation, label: "Synthetic builder", idempotencyKey: randomUUID() });
  return publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, assignments, idempotencyKey: randomUUID() });
}
const liveShifts = async (relation: string) => (await inspect.query<{ id: string; version: number; resolved_start_at: Date }>(
  `SELECT a.id, a.version, a.resolved_start_at FROM bm.shift_assignments a
     JOIN bm.schedule_versions sv ON sv.tenant_id=a.tenant_id AND sv.id=a.schedule_version_id AND sv.status='published'
    WHERE a.employee_location_assignment_id=$1 AND a.state='published' ORDER BY a.resolved_start_at`, [relation])).rows;

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: calendarLocation, tenantName: "Synthetic station fixes", legalEntityName: "Synthetic entity",
    locationName: "Synthetic calendar station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `fix-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  builderLocation = (await createLocation(pool, { sessionId: ownerSession, legalEntityId: legalEntity, name: "Synthetic builder station", type: "gas_station", timezone: "UTC",
    businessDayCutoff: "00:00", currency: "USD", pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" }, idempotencyKey: randomUUID() })).id;
  await person("ann");
  await person("bo");
  today = (await getCalendarPattern(pool, { sessionId: ownerSession, locationId: calendarLocation, fromDate: "2030-01-01", throughDate: "2030-01-01" })).today;
  tomorrow = addDays(today, 1);
  await setCalendarPattern(pool, { sessionId: ownerSession, locationId: calendarLocation, effectiveFrom: today, expectedVersion: 0, shifts: [
    { label: "Morning", start: "07:00", end: "12:00", staff_needed: 2, duties: [] },
    { label: "Night", start: "19:00", end: "07:00", staff_needed: 1, duties: ["pos_report", "pnc_report"] }
  ] });
});

afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("one active work record per person per location", () => {
  it("refuses adding someone to a location where they already work", async () => {
    await expect(assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: who("ann").member, locationId: calendarLocation,
      role: "employee", activeFrom: "2021-01-01", idempotencyKey: randomUUID() })).rejects.toThrow();
    const rows = await inspect.query("SELECT 1 FROM bm.employee_location_assignments WHERE employee_membership_id=$1 AND location_id=$2", [who("ann").member, calendarLocation]);
    expect(rows.rowCount).toBe(1);
  });

  it("the people picker lists active records only", async () => {
    const before = await discoverLocationOptions(pool, { sessionId: ownerSession, locationId: calendarLocation, kind: "person", limit: 50 });
    expect(before?.items.map((item) => item.id)).toEqual(expect.arrayContaining([who("ann").relation, who("bo").relation]));
    const ended = await person("ended").then(() => who("ended").relation);
    await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive', version=version+1 WHERE id=$1", [ended]);
    const after = await discoverLocationOptions(pool, { sessionId: ownerSession, locationId: calendarLocation, kind: "person", limit: 50 });
    expect(after?.items.map((item) => item.id)).not.toContain(ended);
    expect(after?.items.map((item) => item.id)).toContain(who("ann").relation);
  });
});

describe("no overlapping shifts for one person (any location)", () => {
  it("allows two shifts on the same day at different times", async () => {
    await builderPublish([shift(who("ann").builderRelation, addDays(today, 4), "08:00", "12:00"), shift(who("ann").builderRelation, addDays(today, 4), "13:00", "17:00")]);
    expect(await liveShifts(who("ann").builderRelation)).toHaveLength(2);
  });

  it("refuses two overlapping shifts even when the overlap is approved", async () => {
    await expect(builderPublish([shift(who("bo").builderRelation, addDays(today, 5), "08:00", "12:00"), shift(who("bo").builderRelation, addDays(today, 5), "10:00", "14:00")]))
      .rejects.toMatchObject({ code: "BM422", message: expect.stringMatching(/already has a shift .* that overlaps/u) });
    expect(await liveShifts(who("bo").builderRelation)).toHaveLength(0);
  });

  it("the calendar refuses a shift that overlaps one at another location, with or without acknowledgement", async () => {
    // Ann works 08:00-12:00 at the builder station on today+4; the calendar morning there is 07:00-12:00.
    const date = addDays(today, 4);
    await saveCalendarDraft(pool, { sessionId: ownerSession, locationId: calendarLocation, date, position: 1, spot: 1, employeeLocationAssignmentId: who("ann").relation });
    for (const acknowledgeOverlaps of [false, true]) {
      const result = await publishCalendar(pool, { sessionId: ownerSession, locationId: calendarLocation, items: null, acknowledgeOverlaps, idempotencyKey: randomUUID() });
      expect(result.status).toBe("review_required");
    }
    expect(await liveShifts(who("ann").relation)).toHaveLength(0);
  });
});

describe("remove a person from one shift", () => {
  let target = { id: "", version: 0 };
  beforeAll(async () => {
    await saveCalendarDraft(pool, { sessionId: ownerSession, locationId: calendarLocation, date: tomorrow, position: 2, spot: 1, employeeLocationAssignmentId: who("bo").relation });
    await publishCalendar(pool, { sessionId: ownerSession, locationId: calendarLocation, items: [{ date: tomorrow, position: 2, spot: 1 }], acknowledgeOverlaps: false, idempotencyKey: randomUUID() });
    const [row] = await liveShifts(who("bo").relation);
    if (row === undefined) throw new Error("no published shift");
    target = { id: row.id, version: row.version };
  });

  it("an employee cannot remove a shift", async () => {
    await expect(removeShiftAssignment(pool, { sessionId: who("bo").session, locationId: calendarLocation, assignmentId: target.id, expectedVersion: target.version,
      reason: "Synthetic", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "42501" });
  });

  it("refuses a stale version and a blank reason", async () => {
    await expect(removeShiftAssignment(pool, { sessionId: ownerSession, locationId: calendarLocation, assignmentId: target.id, expectedVersion: target.version + 5,
      reason: "Synthetic", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM409" });
    await expect(removeShiftAssignment(pool, { sessionId: ownerSession, locationId: calendarLocation, assignmentId: target.id, expectedVersion: target.version,
      reason: "  ", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM422" });
  });

  it("the owner removes it; it stays as history and the calendar spot is free again", async () => {
    const key = randomUUID();
    const send = () => removeShiftAssignment(pool, { sessionId: ownerSession, locationId: calendarLocation, assignmentId: target.id, expectedVersion: target.version,
      reason: "Added twice by mistake", idempotencyKey: key });
    const removed = await send();
    expect(removed).toMatchObject({ status: "removed", assignment_id: target.id, version: target.version + 1 });
    expect(await send()).toEqual(removed);
    const row = (await inspect.query<{ state: string; revoked_at: Date | null }>("SELECT state, revoked_at FROM bm.shift_assignments WHERE id=$1", [target.id])).rows[0];
    expect(row?.state).toBe("revoked");
    expect(row?.revoked_at).not.toBeNull();
    expect((await inspect.query("SELECT reason FROM bm.shift_removals WHERE assignment_id=$1", [target.id])).rows).toEqual([{ reason: "Added twice by mistake" }]);
    const calendar = await listCalendar(pool, { sessionId: ownerSession, locationId: calendarLocation, fromDate: tomorrow, throughDate: tomorrow });
    expect(calendar.days[0]?.shifts.find((s) => s.position === 2)?.spots[0]?.published).toBeNull();
    await expect(removeShiftAssignment(pool, { sessionId: ownerSession, locationId: calendarLocation, assignmentId: target.id, expectedVersion: target.version + 1,
      reason: "Again", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM404" });
  });
});

describe("end an extra work record (existing duplicates)", () => {
  // Duplicates can no longer be created; make one the way it existed before (triggers off, as the migration owner).
  let r1 = "", r2 = "", extra = "";
  beforeAll(async () => {
    await person("dup");
    r1 = who("dup").builderRelation;
    await builderPublish([shift(r1, addDays(today, 6), "08:00", "12:00"), shift(r1, addDays(today, 7), "08:00", "12:00")]);
    const client = await inspect.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE bm.employee_location_assignments DISABLE TRIGGER employee_location_single_active_record");
      await client.query("ALTER TABLE bm.shift_assignments DISABLE TRIGGER shift_assignment_no_overlap");
      r2 = randomUUID();
      await client.query(`INSERT INTO bm.employee_location_assignments (tenant_id,id,employee_membership_id,location_id,location_role,status,active_from)
                          VALUES ($1,$2,$3,$4,'employee','active','2021-01-01')`, [tenant, r2, who("dup").member, builderLocation]);
      const copy = `INSERT INTO bm.shift_assignments SELECT (jsonb_populate_record(NULL::bm.shift_assignments,
          to_jsonb(a) || jsonb_build_object('id', $2::uuid, 'employee_location_assignment_id', $3::uuid, 'version', 1)
            || CASE WHEN $4::int = 0 THEN '{}'::jsonb ELSE jsonb_build_object(
                 'local_assignment_date', (a.local_assignment_date + $4::int), 'local_start_at', a.local_start_at + make_interval(days => $4::int),
                 'local_end_at', a.local_end_at + make_interval(days => $4::int), 'resolved_start_at', a.resolved_start_at + make_interval(days => $4::int),
                 'resolved_end_at', a.resolved_end_at + make_interval(days => $4::int)) END)).*
          FROM bm.shift_assignments a WHERE a.id = $1`;
      const originals = (await client.query<{ id: string }>("SELECT id FROM bm.shift_assignments WHERE employee_location_assignment_id=$1 ORDER BY resolved_start_at", [r1])).rows;
      for (const row of originals) await client.query(copy, [row.id, randomUUID(), r2, 0]);
      extra = randomUUID();
      await client.query(copy, [originals[1]?.id, extra, r2, 2]);
      await client.query("ALTER TABLE bm.shift_assignments ENABLE TRIGGER shift_assignment_no_overlap");
      await client.query("ALTER TABLE bm.employee_location_assignments ENABLE TRIGGER employee_location_single_active_record");
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  });
  const version = async (id: string) => (await inspect.query<{ version: number; status: string }>("SELECT version, status FROM bm.employee_location_assignments WHERE id=$1", [id])).rows[0];
  const end = async (id: string, sessionId = ownerSession) => endDuplicateLocationRecord(pool, {
    sessionId, locationId: builderLocation, recordId: id, expectedVersion: (await version(id))?.version ?? 1, idempotencyKey: randomUUID() });

  it("only an owner or partner can end a record", async () => {
    await expect(end(r2, who("dup").session)).rejects.toMatchObject({ code: "42501" });
  });

  it("refuses while the record has a shift the other record does not have", async () => {
    await expect(end(r2)).rejects.toMatchObject({ code: "BM422", message: expect.stringMatching(/belongs only to this record/u) });
    expect((await version(r2))?.status).toBe("active");
  });

  it("ends the extra record and removes only its duplicate copies", async () => {
    const extraVersion = (await inspect.query<{ version: number }>("SELECT version FROM bm.shift_assignments WHERE id=$1", [extra])).rows[0]?.version ?? 1;
    await removeShiftAssignment(pool, { sessionId: ownerSession, locationId: builderLocation, assignmentId: extra, expectedVersion: extraVersion, reason: "Not needed", idempotencyKey: randomUUID() });
    // A clock that is still open on a duplicate shift does not block the cleanup (owner, 12 Nov 2026): it is discarded.
    const dupShift = (await inspect.query<{ id: string; resolved_start_at: Date; resolved_end_at: Date }>(
      "SELECT id, resolved_start_at, resolved_end_at FROM bm.shift_assignments WHERE employee_location_assignment_id=$1 AND state='published' ORDER BY resolved_start_at LIMIT 1", [r2])).rows[0];
    const clockId = randomUUID();
    await inspect.query(`INSERT INTO bm.work_clocks (tenant_id,id,location_id,membership_id,employee_location_assignment_id,kind,source_id,source_starts_at,source_ends_at,started_at)
                         VALUES ($1,$2,$3,$4,$5,'shift',$6,$7,$8,$7)`,
      [tenant, clockId, builderLocation, who("dup").member, r2, dupShift?.id, dupShift?.resolved_start_at, dupShift?.resolved_end_at]);
    // Saved work on a duplicate shift (an entry stands in for a time entry) does not block the cleanup (owner, 12 Nov 2026):
    // that shift is kept exactly as it is, every other duplicate shift is removed.
    const keptShift = (await inspect.query<{ id: string; resolved_start_at: Date; resolved_end_at: Date }>(
      `SELECT id, resolved_start_at, resolved_end_at FROM bm.shift_assignments WHERE employee_location_assignment_id=$1 AND state='published'
        AND id <> $2 ORDER BY resolved_start_at LIMIT 1`, [r2, dupShift?.id])).rows[0];
    const dayId = randomUUID();
    await inspect.query(`INSERT INTO bm.business_days (tenant_id,id,location_id,business_date,starts_at,ends_at,timezone_snapshot,business_day_cutoff_snapshot,currency_snapshot,currency_precision_snapshot,location_configuration_version)
                         VALUES ($1,$2,$3,$4,$5,$6,'UTC','00:00','USD',2,1)`,
      [tenant, dayId, builderLocation, keptShift?.resolved_start_at.toISOString().slice(0, 10), keptShift?.resolved_start_at, keptShift?.resolved_end_at]);
    await inspect.query("INSERT INTO bm.ebt_days (tenant_id,location_id,business_day_id) VALUES ($1,$2,$3)", [tenant, builderLocation, dayId]);
    await inspect.query(`INSERT INTO bm.ebt_day_shifts (tenant_id,location_id,business_day_id,shift_assignment_id,starts_at,ends_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [tenant, builderLocation, dayId, keptShift?.id, keptShift?.resolved_start_at, keptShift?.resolved_end_at]);
    const result = await end(r2);
    expect((await inspect.query<{ status: string }>("SELECT status FROM bm.work_clocks WHERE id=$1", [clockId])).rows[0]?.status).toBe("cancelled");
    expect(result).toMatchObject({ status: "ended", record_id: r2, removed_shifts: 1, kept_shifts: 1 });
    expect((await inspect.query<{ state: string }>("SELECT state FROM bm.shift_assignments WHERE id=$1", [keptShift?.id])).rows[0]?.state).toBe("published");
    // The kept shift belongs to an ended duplicate record: it no longer counts as an overlap and is hidden from lists.
    expect((await inspect.query<{ v: boolean }>("SELECT bm.is_ended_duplicate_record($1,$2,$3) AS v", [tenant, builderLocation, r2])).rows[0]?.v).toBe(true);
    expect((await inspect.query<{ v: boolean }>("SELECT bm.is_ended_duplicate_record($1,$2,$3) AS v", [tenant, builderLocation, r1])).rows[0]?.v).toBe(false);
    await expect(inspect.query("SELECT bm.check_shift_overlap($1,$2)", [tenant, keptShift?.id])).resolves.toBeDefined();
    expect((await version(r2))?.status).toBe("inactive");
    expect(await liveShifts(r2)).toHaveLength(1);
    expect(await liveShifts(r1)).toHaveLength(2);
    await expect(end(r1)).rejects.toMatchObject({ code: "BM422", message: expect.stringMatching(/only work record/u) });
  });
});
