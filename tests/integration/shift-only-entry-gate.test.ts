import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createScheduleVersion,
  createTenantFoundation,
  configureEbt,
  configureLottery,
  discoverFuel,
  mutateEbt,
  mutateFuel,
  correctSafeDrop,
  createPayout,
  createSafeDrop,
  createTimeLog,
  getMyShiftStatus,
  getOwnPay,
  mutateLottery,
  setLocationShiftAccess,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  type SafeDropCorrectionInput
} from "@bm/database";
import { clockedWhole } from "../support/own-clock.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) {
  throw new Error("Employee report upload tests require isolated test database URLs.");
}
const pool = createDatabasePool(runtimeUrl);
const inspect = createDatabasePool(migrationUrl);

interface Person { readonly user: string; readonly member: string; readonly relation: string; readonly session: string }

const tenant = randomUUID(), location = randomUUID();
let owner: Person;
const people: Record<string, Person> = {};
function p(name: string): Person {
  const found = people[name];
  if (found === undefined) throw new Error(`Missing fixture person ${name}.`);
  return found;
}

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}

async function person(label: string, role: "employee" | "manager", at = location): Promise<Person> {
  const user = await provisionIdentity(pool, { email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: owner.user, subjectUserId: user, role, idempotencyKey: randomUUID() });
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: owner.user, membershipId: member, locationId: at, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { user, member, relation, session: await session(user) };
}

// The location sits in a fixed-offset zone where it is about midday right now, so shifts around "now"
// never cross a local midnight whatever time of day the suite runs.
const zoneHours = (() => { const h = (12 - new Date().getUTCHours() + 24) % 24; return h > 12 ? h - 24 : h; })();
const zoneName = zoneHours === 0 ? "UTC" : `Etc/GMT${zoneHours > 0 ? "-" : "+"}${Math.abs(zoneHours)}`;
const localIso = (ms: number): string => new Date(ms + zoneHours * 3_600_000).toISOString().slice(0, 19);
const localDateNow = (): string => localIso(Date.now()).slice(0, 10);

/** Publishes shifts around "now" for the given people, each with its own duties. */
let publishedAt = 0;
async function publish(shifts: readonly { readonly who: Person; readonly duties: readonly string[]; readonly startOffsetMs: number; readonly endOffsetMs: number }[]): Promise<readonly string[]> {
  const now = Math.floor(Date.now() / 1000) * 1000;
  publishedAt = now;
  const draft = await createScheduleVersion(pool, { sessionId: owner.session, locationId: location, label: `Entry gate ${randomUUID().slice(0, 6)}`, idempotencyKey: randomUUID() });
  const assignments = shifts.map((shift) => {
    const start = now + shift.startOffsetMs, end = now + shift.endOffsetMs;
    return {
      employeeLocationId: shift.who.relation, localDate: localIso(start).slice(0, 10),
      localStartAt: localIso(start), localEndAt: localIso(end),
      resolvedStartAt: new Date(start).toISOString(), resolvedEndAt: new Date(end).toISOString(),
      startUtcOffsetSeconds: zoneHours * 3600, endUtcOffsetSeconds: zoneHours * 3600, responsibilities: [...shift.duties], overlapApproved: false
    };
  });
  const published = await publishScheduleVersion(pool, { sessionId: owner.session, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, assignments, idempotencyKey: randomUUID() });
  return published.assignmentIds;
}

const minute = 60_000;
const shiftRequired = { code: "42501", message: expect.stringContaining("shift_required") };
const safeDrop = (who: Person, cents = "1000") => createSafeDrop(pool, {
  sessionId: who.session, locationId: location, occurredAt: new Date().toISOString(), category: "Reg Safe", pncMachineId: null,
  amount: { currency: "USD", minorUnits: cents }, idempotencyKey: randomUUID() });
const payout = (who: Person) => createPayout(pool, {
  sessionId: who.session, locationId: location, occurredAt: new Date().toISOString(), shiftAssignmentId: null, method: "Cash",
  purpose: "Owner Expense", amount: { currency: "USD", minorUnits: "500" }, idempotencyKey: randomUUID() });
const lottery = (who: Person, component = "Lottery Sales", field = "Actual") => mutateLottery(pool, {
  sessionId: who.session, locationId: location, action: "create", idempotencyKey: randomUUID(),
  payload: { business_date: localDateNow(), component, field, amount: { currency: "USD", minor_units: "14200" } } });
const gate = (shiftOnly: boolean, version: number) =>
  setLocationShiftAccess(pool, { sessionId: owner.session, locationId: location, shiftOnly, graceMinutes: 60, expectedVersion: version });
let pastShiftId = "", onShiftId = "";

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location, tenantName: "Synthetic entry gate", legalEntityName: "Synthetic entity",
    locationName: "Synthetic gate station", locationType: "gas_station", timezone: zoneName, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `gate-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  const ownerMember = await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = { user: ownerUser, member: ownerMember, relation: "", session: await session(ownerUser) };
  await configureLottery(pool, { sessionId: owner.session, locationId: location, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
  people.onShift = await person("on-shift", "employee");
  people.offShift = await person("off-shift", "employee");
  people.pastShift = await person("past-shift", "employee");
  people.justEnded = await person("just-ended", "employee");
  people.startsSoon = await person("starts-soon", "employee");
  const ids = await publish([
    { who: p("onShift"), duties: ["operations"], startOffsetMs: -30 * minute, endOffsetMs: 30 * minute },
    // Ended 3 hours ago: well outside any grace.
    { who: p("pastShift"), duties: ["operations"], startOffsetMs: -300 * minute, endOffsetMs: -180 * minute },
    // Ended 40 minutes ago: still inside the grace after.
    { who: p("justEnded"), duties: ["operations"], startOffsetMs: -200 * minute, endOffsetMs: -40 * minute },
    // Starts in 45 minutes: outside its own 30-minute grace before, inside the 60-minute location grace.
    { who: p("startsSoon"), duties: ["operations"], startOffsetMs: 45 * minute, endOffsetMs: 105 * minute }
  ]);
  pastShiftId = ids[1] ?? "";
  onShiftId = ids[0] ?? "";
});

afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("shift-only entry gate (Phase 2c part 1, D-44)", () => {
  let version = 0;
  let offShiftDrop = "";

  it("changes nothing while the switch is off: an employee off shift can still enter", async () => {
    const drop = await safeDrop(p("offShift"));
    offShiftDrop = drop.id;
    await expect(payout(p("offShift"))).resolves.toBeDefined();
    await expect(lottery(p("offShift"), "Scratch-Off Sales")).resolves.toBeDefined();
  });

  it("Fuel and EBT already need a live shift for an employee, even with the switch off", async () => {
    await configureEbt(pool, { sessionId: owner.session, locationId: location, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
    const configs = await discoverFuel(pool, { sessionId: owner.session, locationId: location, collection: "configuration" });
    const gradeId = String(configs.items.find((i) => i.kind === "grade")?.id);
    const tankId = String(configs.items.find((i) => i.kind === "tank" && i.grade_id === gradeId)?.id);
    const fuel = (who: Person, shift: string | null) => mutateFuel(pool, { sessionId: who.session, locationId: location, action: "create", idempotencyKey: randomUUID(),
      payload: { business_date: localDateNow(), grade_id: gradeId, tank_id: tankId, shift_assignment_id: shift, kind: "delivery", gallons: "10",
        occurred_at: new Date().toISOString(), expected_worksheet_version: 0 } });
    const ebt = (who: Person, shift: string) => mutateEbt(pool, { sessionId: who.session, locationId: location, action: "create", idempotencyKey: randomUUID(),
      payload: { business_date: localDateNow(), shift_assignment_id: shift, amount: { currency: "USD", minor_units: "100" } } });
    await expect(fuel(p("offShift"), null)).rejects.toMatchObject({ code: "BM404" });
    await expect(fuel(p("pastShift"), pastShiftId)).rejects.toMatchObject({ code: "BM404" });
    await expect(ebt(p("offShift"), onShiftId)).rejects.toMatchObject({ code: "BM404" });
    await expect(ebt(p("pastShift"), pastShiftId)).rejects.toMatchObject({ code: "BM404" });
    await expect(ebt(p("onShift"), onShiftId)).resolves.toBeDefined();
  });

  it("with the switch on, refuses Safe Drops, Payouts and Lottery for an employee who is not on a live shift", async () => {
    await gate(true, version); version += 1;
    await expect(safeDrop(p("offShift"))).rejects.toMatchObject(shiftRequired);
    await expect(payout(p("offShift"))).rejects.toMatchObject(shiftRequired);
    await expect(lottery(p("offShift"), "Lottery Sales", "Registered")).rejects.toMatchObject(shiftRequired);
    // A shift that ended three hours ago does not count either.
    await expect(safeDrop(p("pastShift"))).rejects.toMatchObject(shiftRequired);
  });

  it("lets an employee on a live shift, just after one, or inside the location grace before one, enter", async () => {
    await expect(safeDrop(p("onShift"))).resolves.toBeDefined();
    await expect(payout(p("onShift"))).resolves.toBeDefined();
    await expect(lottery(p("onShift"), "Lottery Sales")).resolves.toBeDefined();
    await expect(safeDrop(p("justEnded"))).resolves.toBeDefined();
    // Not yet started, but inside the location's 60-minute grace before (the shift's own is 30).
    await expect(safeDrop(p("startsSoon"))).resolves.toBeDefined();
  });

  it("never blocks the owner", async () => {
    await expect(safeDrop(owner)).resolves.toBeDefined();
    await expect(payout(owner)).resolves.toBeDefined();
    await expect(lottery(owner, "Lottery Payouts")).resolves.toBeDefined();
  });

  it("still lets an employee correct their own earlier entry off shift", async () => {
    const correction: SafeDropCorrectionInput = {
      sessionId: p("offShift").session, locationId: location, recordId: offShiftDrop, expectedVersion: 1,
      occurredAt: new Date().toISOString(), category: "Reg Safe", pncMachineId: null,
      amount: { currency: "USD", minorUnits: "1100" }, idempotencyKey: randomUUID() };
    await expect(correctSafeDrop(pool, correction)).resolves.toBeDefined();
  });

  it("leaves hours and pay alone: an off-shift employee can record hours for a past shift and see their own pay", async () => {
    await clockedWhole(inspect, pastShiftId);
    const log = await createTimeLog(pool, {
      sessionId: p("pastShift").session, locationId: location, employeeLocationId: p("pastShift").relation, shiftAssignmentId: pastShiftId,
      startsAt: new Date(publishedAt - 300 * minute).toISOString().slice(0, 19) + "Z", endsAt: new Date(publishedAt - 180 * minute).toISOString().slice(0, 19) + "Z",
      breaks: [], idempotencyKey: randomUUID() });
    expect(log).toBeDefined();
    await expect(getOwnPay(pool, { sessionId: p("pastShift").session })).resolves.toBeDefined();
  });

  it("reports each person's shift status for the locked page and the previous-shift view", async () => {
    const off = await getMyShiftStatus(pool, { sessionId: p("pastShift").session, locationId: location });
    expect(off).toMatchObject({ shift_only: true, grace_minutes: 60, applies_to_me: true, live: false, locked: true, current_shift: null, next_shift: null });
    // The previous shift and the totals of the person's own entries since it started (the safe drop refused above left nothing).
    expect(off.previous_shift?.id).toBe(pastShiftId);
    expect(off.previous_totals).toMatchObject({ currency: "USD", since: off.previous_shift?.starts_at,
      safe_drops: { count: 0, total_minor_units: "0" }, payouts: { count: 0, total_minor_units: "0" } });
    const on = await getMyShiftStatus(pool, { sessionId: p("onShift").session, locationId: location });
    expect(on).toMatchObject({ live: true, locked: false, current_shift: { id: expect.any(String) } });
    // Not live yet, but its window opens 60 minutes before the start, so it counts as live already.
    const soon = await getMyShiftStatus(pool, { sessionId: p("startsSoon").session, locationId: location });
    expect(soon).toMatchObject({ live: true, locked: false, current_shift: { id: expect.any(String) } });
    // An employee with no shift at all: locked, nothing to count down to.
    await expect(getMyShiftStatus(pool, { sessionId: p("offShift").session, locationId: location }))
      .resolves.toMatchObject({ locked: true, next_shift: null, previous_shift: null, previous_totals: null });
    // The owner is never locked.
    await expect(getMyShiftStatus(pool, { sessionId: owner.session, locationId: location }))
      .resolves.toMatchObject({ shift_only: true, applies_to_me: false, locked: false });
  });

  it("counts the person's own entries since the previous shift started and points at the next shift", async () => {
    const minuteMs = 60_000;
    const later = await person("later-shift", "employee");
    people.laterShift = later;
    // Ended 2 hours ago, then the next one starts in 3 hours.
    const [previousId, nextId] = await publish([
      { who: later, duties: ["operations"], startOffsetMs: -240 * minuteMs, endOffsetMs: -120 * minuteMs },
      { who: later, duties: ["operations"], startOffsetMs: 180 * minuteMs, endOffsetMs: 300 * minuteMs }
    ]);
    // Entries made during the previous shift: inserted with the switch off, then the switch back on.
    await gate(false, version); version += 1;
    await safeDrop(later, "2500"); await safeDrop(later, "1500"); await payout(later);
    await gate(true, version); version += 1;
    const status = await getMyShiftStatus(pool, { sessionId: later.session, locationId: location });
    expect(status).toMatchObject({ locked: true, previous_shift: { id: previousId }, next_shift: { id: nextId },
      previous_totals: { safe_drops: { count: 2, total_minor_units: "4000" }, payouts: { count: 1, total_minor_units: "500" } } });
    // The next shift opens one grace (60 minutes) before it starts.
    const next = status.next_shift;
    expect(next === null ? 0 : Date.parse(next.starts_at) - Date.parse(next.opens_at)).toBe(60 * minuteMs);
  });

  it("unlocks again when the switch goes off", async () => {
    await gate(false, version); version += 1;
    await expect(safeDrop(p("offShift"))).resolves.toBeDefined();
  });
});
