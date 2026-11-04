import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createTenantFoundation,
  getCalendarPattern,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  setCalendarDayNeed,
  setCalendarPattern,
  type CalendarShiftInput
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Calendar pattern tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl);

const tenant = randomUUID(), location = randomUUID(), otherLocation = randomUUID();
let ownerSession = "", employeeSession = "", ownerUser = "";

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}

// A fixed-offset zone keeps "today" predictable: the location's local date is read back from the database.
const gas: readonly CalendarShiftInput[] = [
  { label: "Morning", start: "06:00", end: "18:00", staff_needed: 1, duties: [] },
  { label: "Evening", start: "18:00", end: "06:00", staff_needed: 1, duties: ["pos_report", "pnc_report"] }
];
const addDays = (iso: string, days: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const view = (from: string, through: string, at = location) =>
  getCalendarPattern(pool, { sessionId: ownerSession, locationId: at, fromDate: from, throughDate: through });
const save = (effectiveFrom: string, shifts: readonly CalendarShiftInput[], expectedVersion: number, at = location) =>
  setCalendarPattern(pool, { sessionId: ownerSession, locationId: at, effectiveFrom, shifts, expectedVersion });
const invalid = { code: "BM422" };
let today = "";

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location, tenantName: "Synthetic calendar", legalEntityName: "Synthetic entity",
    locationName: "Synthetic calendar station", locationType: "gas_station", timezone: "America/New_York", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `cal-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  const employee = await provisionIdentity(pool, { email: `cal-emp-${randomUUID()}@example.test`, name: "Synthetic employee", emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: employee, role: "employee", idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  employeeSession = await session(employee);
  today = (await view("2030-01-01", "2030-01-01")).today;
});

afterAll(async () => { await pool.end(); });

describe("D-45 shift pattern", () => {
  it("starts empty: no pattern means every day is closed", async () => {
    const v = await view(today, addDays(today, 2));
    expect(v.version).toBe(0);
    expect(v.can_edit).toBe(true);
    expect(v.patterns).toEqual([]);
    expect(v.days.map((d) => d.shifts.length)).toEqual([0, 0, 0]);
  });

  it("saves the gas-station default and shows it on every day from the effective date", async () => {
    const saved = await save(today, gas, 0);
    expect(saved).toMatchObject({ version: 1, effective_from: today, cleared_day_needs: 0 });
    const v = await view(today, addDays(today, 3));
    expect(v.version).toBe(1);
    expect(v.days).toHaveLength(4);
    for (const day of v.days) {
      expect(day.shifts.map((s) => [s.position, s.label, s.start, s.end, s.end_day_offset, s.staff_needed, s.duties])).toEqual([
        [1, "Morning", "06:00", "18:00", 0, 1, []],
        [2, "Evening", "18:00", "06:00", 1, 1, ["pnc_report", "pos_report"]]
      ]);
    }
  });

  it("refuses a stale version and a start in the past", async () => {
    await expect(save(addDays(today, 5), gas, 0)).rejects.toMatchObject({ code: "BM409" });
    await expect(save(addDays(today, -1), gas, 1)).rejects.toMatchObject(invalid);
  });

  it("a future pattern takes over on its date; the earlier one stays history", async () => {
    const from = addDays(today, 7);
    const three: readonly CalendarShiftInput[] = [
      { label: "Opening", start: "05:30", end: "11:00", staff_needed: 2, duties: [] },
      { label: "Lunch", start: "11:00", end: "16:30", staff_needed: 3, duties: ["pos_report"] },
      { label: "Close", start: "16:30", end: "22:00", staff_needed: 2, duties: ["pnc_report"] }
    ];
    await save(from, three, 1);
    const v = await view(addDays(from, -1), from);
    expect(v.days[0]?.shifts).toHaveLength(2);
    expect(v.days[1]?.shifts.map((s) => s.label)).toEqual(["Opening", "Lunch", "Close"]);
    expect(v.patterns.map((p) => p.effective_from)).toEqual([today, from]);
    // The same future date can be saved again; the new list replaces the old.
    const again = await save(from, gas, 2);
    expect(again.version).toBe(3);
    const w = await view(from, from);
    expect(w.days[0]?.shifts.map((s) => s.label)).toEqual(["Morning", "Evening"]);
  });

  it.each([
    ["no shifts", []],
    ["seven shifts", Array.from({ length: 7 }, (_, i) => ({ label: `S${i}`, start: `${String(i * 3).padStart(2, "0")}:00`, end: `${String(i * 3 + 2).padStart(2, "0")}:00`, staff_needed: 1, duties: [] }))],
    ["not 30-minute steps", [{ label: "A", start: "06:15", end: "12:00", staff_needed: 1, duties: [] }]],
    ["under one hour", [{ label: "A", start: "06:00", end: "06:30", staff_needed: 1, duties: [] }]],
    ["same start and end", [{ label: "A", start: "06:00", end: "06:00", staff_needed: 1, duties: [] }]],
    ["overlap", [
      { label: "A", start: "06:00", end: "14:00", staff_needed: 1, duties: [] },
      { label: "B", start: "13:30", end: "20:00", staff_needed: 1, duties: [] }]],
    ["runs into the next morning's first shift", [
      { label: "A", start: "06:00", end: "14:00", staff_needed: 1, duties: [] },
      { label: "B", start: "14:00", end: "07:00", staff_needed: 1, duties: [] }]],
    ["people needed zero", [{ label: "A", start: "06:00", end: "12:00", staff_needed: 0, duties: [] }]],
    ["people needed 21", [{ label: "A", start: "06:00", end: "12:00", staff_needed: 21, duties: [] }]],
    ["unknown duty", [{ label: "A", start: "06:00", end: "12:00", staff_needed: 1, duties: ["lottery" as never] }]],
    ["blank name", [{ label: "  ", start: "06:00", end: "12:00", staff_needed: 1, duties: [] }]]
  ] as const)("refuses %s", async (_name, shifts) => {
    const v = await view(today, today);
    await expect(save(addDays(today, 20), shifts as readonly CalendarShiftInput[], v.version)).rejects.toMatchObject(invalid);
  });

  it("allows gaps (closed hours) and sorts shifts by start time", async () => {
    const v = await view(today, today);
    await save(addDays(today, 30), [
      { label: "Dinner", start: "17:00", end: "23:00", staff_needed: 4, duties: [] },
      { label: "Lunch", start: "11:00", end: "15:00", staff_needed: 2, duties: ["pos_report"] }
    ], v.version);
    const w = await view(addDays(today, 30), addDays(today, 30));
    expect(w.days[0]?.shifts.map((s) => [s.position, s.label])).toEqual([[1, "Lunch"], [2, "Dinner"]]);
  });

  it("changes the people needed for one day and puts it back", async () => {
    const day = addDays(today, 2);
    const changed = await setCalendarDayNeed(pool, { sessionId: ownerSession, locationId: location, date: day, position: 1, staffNeeded: 3, reason: "Truck day" });
    expect(changed.shifts[0]).toMatchObject({ staff_needed: 3, default_staff_needed: 1, overridden: true, override_reason: "Truck day" });
    expect(changed.shifts[1]).toMatchObject({ staff_needed: 1, overridden: false });
    const other = await view(addDays(day, 1), addDays(day, 1));
    expect(other.days[0]?.shifts[0]?.staff_needed).toBe(1);
    const zero = await setCalendarDayNeed(pool, { sessionId: ownerSession, locationId: location, date: day, position: 2, staffNeeded: 0, reason: null });
    expect(zero.shifts[1]).toMatchObject({ staff_needed: 0, overridden: true });
    const back = await setCalendarDayNeed(pool, { sessionId: ownerSession, locationId: location, date: day, position: 1, staffNeeded: null, reason: null });
    expect(back.shifts[0]).toMatchObject({ staff_needed: 1, overridden: false });
  });

  it("refuses a staffing change for a past day or a shift the day does not have", async () => {
    await expect(setCalendarDayNeed(pool, { sessionId: ownerSession, locationId: location, date: addDays(today, -1), position: 1, staffNeeded: 2, reason: null })).rejects.toMatchObject(invalid);
    await expect(setCalendarDayNeed(pool, { sessionId: ownerSession, locationId: location, date: addDays(today, 1), position: 3, staffNeeded: 2, reason: null })).rejects.toMatchObject(invalid);
  });

  it("saving a pattern clears one-day changes from its date on and says how many", async () => {
    const day = addDays(today, 2);
    const v = await view(today, today);
    const saved = await save(addDays(today, 1), gas, v.version);
    expect(saved.cleared_day_needs).toBe(1);
    const w = await view(day, day);
    expect(w.days[0]?.shifts[1]).toMatchObject({ staff_needed: 1, overridden: false });
  });

  it("an employee can neither read nor change the calendar; an unknown location is not found", async () => {
    await expect(getCalendarPattern(pool, { sessionId: employeeSession, locationId: location, fromDate: today, throughDate: today })).rejects.toMatchObject({ code: "42501" });
    await expect(setCalendarPattern(pool, { sessionId: employeeSession, locationId: location, effectiveFrom: addDays(today, 40), shifts: gas, expectedVersion: 99 })).rejects.toMatchObject({ code: "42501" });
    await expect(setCalendarDayNeed(pool, { sessionId: employeeSession, locationId: location, date: addDays(today, 1), position: 1, staffNeeded: 2, reason: null })).rejects.toMatchObject({ code: "42501" });
    await expect(getCalendarPattern(pool, { sessionId: ownerSession, locationId: otherLocation, fromDate: today, throughDate: today })).rejects.toMatchObject({ code: "BM404" });
  });

  it("refuses a range longer than 92 days", async () => {
    await expect(view(today, addDays(today, 93))).rejects.toMatchObject(invalid);
    expect((await view(today, addDays(today, 92))).days).toHaveLength(93);
  });

  it("writes an audit event for each save and each staffing change", async () => {
    const inspect = createDatabasePool(migrationUrl);
    try {
      const rows = await inspect.query<{ action: string; n: string }>(
        `SELECT action, count(*)::text AS n FROM bm.audit_events WHERE tenant_id=$1 AND action LIKE 'schedule.calendar_%' GROUP BY action ORDER BY action`, [tenant]);
      const counts = Object.fromEntries(rows.rows.map((row) => [row.action, Number(row.n)]));
      expect(counts["schedule.calendar_pattern.saved"]).toBeGreaterThanOrEqual(5);
      expect(counts["schedule.calendar_day_need.changed"]).toBe(3);
    } finally { await inspect.end(); }
  });
});
