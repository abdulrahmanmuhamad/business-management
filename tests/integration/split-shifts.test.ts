import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, createDatabasePool, createTenantFoundation, databaseErrorCode, getCalendarPattern, listCalendar,
  listShiftsOutsideCalendar, provisionIdentity, provisionTenantPrimaryOwner, publishCalendar, removeShiftAssignment, saveCalendarDraft,
  setCalendarPattern, splitShift, undoShiftSplit, type CalendarSpot
} from "@bm/database";

// Migration 271 (owner, 18 Dec 2026): someone covers the start, middle or end of a shift; the parts add up to the
// shift, each person has their own part, and Undo split puts it back.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", today = "";
const rel: Record<string, string> = {};
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

async function session(userId: string) {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function person(label: string) {
  const user = await provisionIdentity(pool, { email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z' WHERE tenant_id=$1 AND id=$2", [tenant, member]);
  rel[label] = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
}
const failure = async (work: Promise<unknown>) => { try { await work; } catch (e) { return { code: databaseErrorCode(e), message: e instanceof Error ? e.message : "" }; } return undefined; };
async function spot(date: string): Promise<CalendarSpot> {
  const list = await listCalendar(pool, { sessionId: ownerSession, locationId: location, fromDate: date, throughDate: date });
  const found = list.days[0]?.shifts[0]?.spots[0];
  if (found === undefined) throw new Error("no spot");
  return found;
}
async function version(assignment: string) {
  return (await inspect.query<{ version: number }>("SELECT version FROM bm.shift_assignments WHERE id=$1", [assignment])).rows[0]?.version ?? 0;
}
const split = async (date: string, cover: string, from: string, until: string, key = randomUUID()) => {
  const s = await spot(date); const id = s.published?.assignment_id ?? "";
  return splitShift(pool, { sessionId: ownerSession, locationId: location, assignmentId: id, expectedVersion: await version(id),
    coverEmployeeLocationId: rel[cover] ?? "", coverStart: `${date}T${from}`, coverEnd: `${date}T${until}`, reason: "Doctor visit", idempotencyKey: key });
};
const days: string[] = [];

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic split", legalEntityName: "Synthetic entity",
    locationName: "Synthetic split station", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `split-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  await person("mo"); await person("ali"); await person("sara");
  today = (await getCalendarPattern(pool, { sessionId: ownerSession, locationId: location, fromDate: "2030-01-01", throughDate: "2030-01-01" })).today;
  await setCalendarPattern(pool, { sessionId: ownerSession, locationId: location, effectiveFrom: today, expectedVersion: 0, shifts: [
    { label: "Day", start: "07:00", end: "19:00", staff_needed: 1, duties: [] }] });
  for (let i = 2; i <= 6; i++) {
    const date = addDays(today, i); days.push(date);
    await saveCalendarDraft(pool, { sessionId: ownerSession, locationId: location, date, position: 1, spot: 1, employeeLocationAssignmentId: rel.mo ?? "" });
  }
  // Sara works the afternoon of the last day elsewhere on the calendar? She has an extra shift there, so she's busy.
  expect(await publishCalendar(pool, { sessionId: ownerSession, locationId: location, items: null, acknowledgeOverlaps: false, idempotencyKey: randomUUID() }))
    .toMatchObject({ status: "published" });
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("split a shift", () => {
  it("middle: the main person keeps 7–11 and 2–7, the cover works 11–2, and the calendar shows it", async () => {
    const date = days[0] ?? "";
    const result = await split(date, "ali", "11:00", "14:00");
    expect(result.split.kind).toBe("middle");
    expect(result.split.parts.map((p) => [p.role, p.employee_location_assignment_id, p.local_start.slice(11), p.local_end.slice(11)])).toEqual([
      ["main", rel.mo, "07:00", "11:00"], ["cover", rel.ali, "11:00", "14:00"], ["main", rel.mo, "14:00", "19:00"]]);
    const s = await spot(date);
    expect(s.published?.employee_location_assignment_id).toBe(rel.mo);
    expect(s.published?.split?.split_id).toBe(result.split.split_id);
    const list = await listCalendar(pool, { sessionId: ownerSession, locationId: location, fromDate: date, throughDate: date });
    expect(list.days[0]?.unmanaged).toEqual([]);
    expect((await listShiftsOutsideCalendar(pool, { sessionId: ownerSession, locationId: location })).items).toEqual([]);
    // Every part is its own published shift with its own times.
    const parts = (await inspect.query<{ n: string }>(`SELECT count(*)::text AS n FROM bm.shift_assignments
      WHERE tenant_id=$1 AND local_assignment_date=$2 AND state='published'`, [tenant, date])).rows[0]?.n;
    expect(parts).toBe("3");
  });
  it("start and end kinds", async () => {
    const start = await split(days[1] ?? "", "ali", "07:00", "11:00");
    expect(start.split.kind).toBe("start");
    expect(start.split.parts.map((p) => p.role)).toEqual(["cover", "main"]);
    const end = await split(days[2] ?? "", "ali", "15:00", "19:00");
    expect(end.split.kind).toBe("end");
    expect(end.split.parts.map((p) => p.role)).toEqual(["main", "cover"]);
  });
  it("refuses the whole shift, times outside it, the same person, a busy cover and a second split", async () => {
    const date = days[3] ?? "";
    expect(await failure(split(date, "ali", "07:00", "19:00"))).toMatchObject({ code: "BM422" });
    expect(await failure(split(date, "ali", "06:00", "09:00"))).toMatchObject({ code: "BM422" });
    expect(await failure(split(date, "mo", "09:00", "11:00"))).toMatchObject({ code: "BM422" });
    // Ali already covers 11–2 on the first day.
    const busy = await spot(days[0] ?? "");
    expect(busy.published?.split).toBeTruthy();
    expect(await failure(splitShift(pool, { sessionId: ownerSession, locationId: location, assignmentId: busy.published?.assignment_id ?? "",
      expectedVersion: await version(busy.published?.assignment_id ?? ""), coverEmployeeLocationId: rel.sara ?? "",
      coverStart: `${days[0]}T08:00`, coverEnd: `${days[0]}T09:00`, reason: "x", idempotencyKey: randomUUID() }))).toMatchObject({ code: "BM409" });
  });
  it("a split spot can't be drafted over or removed", async () => {
    const date = days[0] ?? "";
    expect(await failure(saveCalendarDraft(pool, { sessionId: ownerSession, locationId: location, date, position: 1, spot: 1, employeeLocationAssignmentId: rel.sara ?? "" })))
      .toMatchObject({ code: "BM409" });
    const s = await spot(date); const id = s.published?.assignment_id ?? "";
    expect(await failure(removeShiftAssignment(pool, { sessionId: ownerSession, locationId: location, assignmentId: id, expectedVersion: await version(id),
      reason: "x", idempotencyKey: randomUUID() }))).toMatchObject({ code: "BM409" });
  });
  it("undo puts one shift back for the main person", async () => {
    const date = days[0] ?? "";
    const s = await spot(date);
    const undone = await undoShiftSplit(pool, { sessionId: ownerSession, locationId: location, splitId: s.published?.split?.split_id ?? "",
      expectedVersion: s.published?.split?.version ?? 0, idempotencyKey: randomUUID() });
    expect(undone.status).toBe("undone");
    const after = await spot(date);
    expect(after.published?.assignment_id).toBe(undone.assignment_id);
    expect(after.published?.employee_location_assignment_id).toBe(rel.mo);
    expect(after.published?.split ?? null).toBeNull();
    const rows = (await inspect.query<{ relation: string; s: string; e: string }>(`SELECT employee_location_assignment_id AS relation,
      to_char(local_start_at,'HH24:MI') AS s, to_char(local_end_at,'HH24:MI') AS e FROM bm.shift_assignments
      WHERE tenant_id=$1 AND local_assignment_date=$2 AND state='published'`, [tenant, date])).rows;
    expect(rows).toEqual([{ relation: rel.mo, s: "07:00", e: "19:00" }]);
    // Ali is free again, so the shift can be split once more.
    expect((await split(date, "ali", "09:00", "10:00")).split.kind).toBe("middle");
  });
  it("a retry with the same key gives the same answer", async () => {
    const date = days[4] ?? ""; const key = randomUUID();
    const s = await spot(date); const id = s.published?.assignment_id ?? ""; const v = await version(id);
    const body = { sessionId: ownerSession, locationId: location, assignmentId: id, expectedVersion: v, coverEmployeeLocationId: rel.sara ?? "",
      coverStart: `${date}T17:00`, coverEnd: `${date}T19:00`, reason: "Leaves early", idempotencyKey: key };
    const first = await splitShift(pool, body);
    expect(await splitShift(pool, body)).toEqual(first);
  });
});
