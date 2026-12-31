import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, applyLocationOperationsPreset, askAutoClockDay, assignLocation, changeMembership, checkAutoClockWeek, countAutomaticShifts, createDatabasePool, createLocation, createPayout, createSafeDrop, createScheduleVersion, createTenantFoundation,
  createVirtualEmployee, decideAutoClockAsk, deleteVirtualEmployee, listAutoClockAsks, listVirtualEmployees, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readAutoClock,
  readAutoClockWeek, readMyAutoClock, readTeamHours, readTeamPay, readTransactionsDay, readVirtualRights, readVirtualSummary, saveVirtualEmployee, setAutoClock, setAutoClockDay, setPayRate, setVirtualRights, startWorkClock
} from "@bm/database";

// Owner, 31 Dec 2026 (migration 291): virtual employees, and automatic clock in and out.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), admin = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? ""), worker_ = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), A = randomUUID();
let B = "", ownerUser = "", owner = "", partner = "", manager = "", managerMember = "", omar = "", omarRel = "", george = "", georgeA = "", version = 1;
const DAY = 86_400_000, refused = (constraint: string) => expect.objectContaining({ constraint });
const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
const monday = (iso: string) => { const d = new Date(`${iso}T00:00:00Z`); return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY).toISOString().slice(0, 10); };

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function member(name: string, role: "manager" | "employee" | "partner", at: string | null) {
  const user = await provisionIdentity(pool, { email: `virt-${name.toLowerCase()}-${randomUUID()}@example.test`, name, emailVerified: true });
  const id = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
  await admin.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z' WHERE id=$1", [id]);
  const relation = at === null || role === "partner" ? "" : await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: id, locationId: at, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { id, relation, user, session: await session(user) };
}
/** Someone added "today" whose shifts of the last days the test needs. */
async function backdate(id: string) {
  const client = await admin.connect();
  try {
    await client.query("BEGIN"); await client.query("SET LOCAL bm.virtual_change='on'");
    await client.query("UPDATE bm.employee_location_assignments SET active_from='2020-01-01' WHERE employee_membership_id=$1", [id]);
    await client.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z' WHERE id=$1", [id]);
    await client.query("COMMIT");
  } finally { client.release(); }
}
const shift = (relation: string, date: string, from = "08", to = "16") => ({ employeeLocationId: relation, localDate: date, localStartAt: `${date}T${from}:00:00`, localEndAt: `${date}T${to}:00:00`,
  resolvedStartAt: `${date}T${from}:00:00Z`, resolvedEndAt: `${date}T${to}:00:00Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false });
async function publish(at: string, assignments: ReturnType<typeof shift>[]) {
  const draft = await createScheduleVersion(pool, { sessionId: owner, locationId: at, label: "Synthetic days", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: owner, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(), assignments });
}
const shiftOf = async (relation: string, date: string) => (await admin.query<{ id: string }>("SELECT id FROM bm.shift_assignments WHERE employee_location_assignment_id=$1 AND local_assignment_date=$2 AND state='published' ORDER BY published_at DESC LIMIT 1", [relation, date])).rows[0]?.id ?? "";
const hoursDay = async (relation: string, date: string) => (await readTeamHours(pool, { sessionId: owner, locationId: A, weekStart: monday(date) })).people.find((p) => p.employee_location_id === relation)?.days.find((d) => d.planned_start?.startsWith(date));
const people = async (s = owner) => (await listVirtualEmployees(pool, { sessionId: s })).people;
const set = (s: string, id: string, what: "scheduled" | "times" | "absent", times: readonly [string, string] | null = null) =>
  setAutoClockDay(pool, { sessionId: s, locationId: A, shiftId: id, what, startsAt: times?.[0] ?? null, endsAt: times?.[1] ?? null, reason: "Synthetic", key: randomUUID() });

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: A, tenantName: "Synthetic virtual", legalEntityName: "Synthetic entity", locationName: "Synthetic station A",
    locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `virt-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  B = (await createLocation(pool, { sessionId: owner, legalEntityId: legalEntity, name: "Synthetic station B", type: "gas_station", timezone: "UTC", businessDayCutoff: "00:00", currency: "USD",
    pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" }, idempotencyKey: randomUUID() })).id;
  partner = (await member("Pat", "partner", null)).session;
  const m = await member("Dana", "manager", A); manager = m.session; managerMember = m.id;
  await applyLocationOperationsPreset(pool, { sessionId: owner, locationId: A, membershipId: m.id, kind: "manager", includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  const o = await member("Omar", "employee", A); omar = o.session; omarRel = o.relation;
});
afterAll(async () => { await Promise.all([pool.end(), admin.end(), worker_.end()]); });

describe("virtual employees", () => {
  it("the owner adds one with a name, stores and a rate; a manager or an employee cannot", async () => {
    const input = { firstName: " George ", lastName: "Miller", startsOn: day(0), stores: [{ location_id: A, hourly_rate: 14 }, { location_id: B, hourly_rate: 14.5 }] };
    await expect(createVirtualEmployee(pool, { sessionId: manager, ...input })).rejects.toEqual(refused("virtual_access"));
    await expect(createVirtualEmployee(pool, { sessionId: omar, ...input })).rejects.toEqual(refused("virtual_access"));
    await expect(createVirtualEmployee(pool, { sessionId: owner, ...input, startsOn: day(-1) })).rejects.toEqual(refused("virtual_start"));
    await expect(createVirtualEmployee(pool, { sessionId: owner, ...input, stores: [] })).rejects.toEqual(refused("virtual_stores"));
    await expect(createVirtualEmployee(pool, { sessionId: owner, ...input, firstName: " " })).rejects.toEqual(refused("virtual_name"));
    george = (await createVirtualEmployee(pool, { sessionId: owner, ...input })).id;
    const [person] = await people();
    expect(person).toMatchObject({ id: george, name: "George Miller", can_edit: true, can_delete: true, stores: [{ location_id: A, hourly_rate: "14" }, { location_id: B, hourly_rate: "14.5" }] });
    georgeA = person?.stores[0]?.employee_location_id ?? "";
    // A manager sees the people of their store, without the rate.
    expect(await people(manager)).toMatchObject([{ id: george, can_edit: false, can_delete: false, stores: [{ location_id: A, hourly_rate: null }] }]);
  });

  it("nobody can sign in as them, and no other screen can change them", async () => {
    const user = (await admin.query<{ user_id: string; email: string }>("SELECT v.user_id, u.email FROM bm.virtual_employees v JOIN bm_auth.users u ON u.id=v.user_id WHERE membership_id=$1", [george])).rows[0];
    expect(user?.email).toMatch(/@virtual\.invalid$/u);
    await expect(session(user?.user_id ?? "")).rejects.toEqual(refused("virtual_no_sign_in"));
    await expect(changeMembership(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: george, role: "manager", status: "active", expectedVersion: 1, idempotencyKey: randomUUID() })).rejects.toEqual(refused("virtual_only_here"));
  });

  it("the whole shift counts once when it ends, without a clock, and is paid at the store's rate", async () => {
    await backdate(george);
    await publish(A, [shift(georgeA, day(-2)), shift(georgeA, day(-1)), shift(georgeA, day(2)), shift(omarRel, day(-2)), shift(omarRel, day(-1), "16", "20")]);
    expect(await countAutomaticShifts(worker_)).toBeGreaterThanOrEqual(2);
    await countAutomaticShifts(worker_);
    const logs = await admin.query("SELECT 1 FROM bm.time_logs WHERE employee_location_assignment_id=$1", [georgeA]);
    expect(logs.rowCount).toBe(2);
    expect(await hoursDay(georgeA, day(-1))).toMatchObject({ status: "recorded", auto: true, auto_changed_by: null, paid_seconds: "28800" });
    // Omar clocks in himself: nothing is counted for him.
    expect(await hoursDay(omarRel, day(-2))).toMatchObject({ status: "missing", auto: false });
    const row = (await readTeamPay(pool, { sessionId: owner, locationId: A, mode: "range", from: day(-2), through: day(0) })).rows.find((r) => r.employee_location_id === georgeA);
    expect(row).toMatchObject({ virtual: true, paid_seconds: "57600", rate_missing: true });
    // A rate starts the day they start; the owner can set an earlier one in Pay, as for everyone.
    await setPayRate(pool, { sessionId: owner, employeeLocationId: georgeA, hourlyRate: "14", effectiveFrom: "2020-01-01" });
    expect((await readTeamPay(pool, { sessionId: owner, locationId: A, mode: "range", from: day(-2), through: day(0) })).rows.find((r) => r.employee_location_id === georgeA)?.earned_minor).toBe("22400");
  });

  it("the owner changes a day: other times, did not come, and back", async () => {
    const id = await shiftOf(georgeA, day(-1));
    await set(owner, id, "times", [`${day(-1)}T08:00:00Z`, `${day(-1)}T14:00:00Z`]);
    expect(await hoursDay(georgeA, day(-1))).toMatchObject({ status: "recorded", paid_seconds: "21600", auto_changed_by: "Synthetic owner" });
    await set(owner, id, "absent");
    expect(await hoursDay(georgeA, day(-1))).toMatchObject({ status: "absent", paid_seconds: "0" });
    // The worker does not count it again.
    await countAutomaticShifts(worker_);
    expect((await hoursDay(georgeA, day(-1)))?.status).toBe("absent");
    await set(partner, id, "scheduled");
    expect(await hoursDay(georgeA, day(-1))).toMatchObject({ status: "recorded", paid_seconds: "28800" });
    await set(owner, id, "times", [`${day(-1)}T07:00:00Z`, `${day(-1)}T17:00:00Z`]);
    expect((await hoursDay(georgeA, day(-1)))?.worked_seconds).toBe("36000");
    await expect(set(owner, id, "times", [`${day(-1)}T14:00:00Z`, `${day(-1)}T10:00:00Z`])).rejects.toEqual(refused("auto_clock_times"));
    await expect(set(owner, await shiftOf(georgeA, day(2)), "absent")).rejects.toEqual(refused("auto_clock_not_started"));
    await expect(set(owner, await shiftOf(omarRel, day(-2)), "absent")).rejects.toEqual(refused("auto_clock_not_here"));
  });
});

describe("what a manager may do", () => {
  it("nothing until the owner switches it on, then only what was chosen", async () => {
    const id = await shiftOf(georgeA, day(-1));
    await expect(set(manager, id, "scheduled")).rejects.toEqual(refused("virtual_hours_right"));
    await expect(setVirtualRights(pool, { sessionId: manager, locationId: A, membershipId: managerMember, rights: ["hours"] })).rejects.toEqual(refused("virtual_owner_only"));
    await setVirtualRights(pool, { sessionId: partner, locationId: A, membershipId: managerMember, rights: ["hours"] });
    expect(await readVirtualRights(pool, { sessionId: owner, locationId: A, membershipId: managerMember })).toEqual({ can_edit: true, rights: ["hours"] });
    await set(manager, id, "scheduled");
    expect((await hoursDay(georgeA, day(-1)))?.auto_changed_by).toBe("Dana");
    await expect(saveVirtualEmployee(pool, { sessionId: manager, id: george, expectedVersion: version, firstName: "Geo", lastName: "Miller", stores: [{ location_id: A, hourly_rate: 20 }] })).rejects.toEqual(refused("virtual_access"));
    await setVirtualRights(pool, { sessionId: owner, locationId: A, membershipId: managerMember, rights: ["edit", "hours"] });
    version = (await saveVirtualEmployee(pool, { sessionId: manager, id: george, expectedVersion: version, firstName: "Geo", lastName: "Miller", stores: [{ location_id: A, hourly_rate: 15 }] })).version;
    // Station B is not the manager's: it stays, with its rate.
    expect(await people()).toMatchObject([{ name: "Geo Miller", stores: [{ location_id: A, hourly_rate: "15" }, { location_id: B, hourly_rate: "14.5" }] }]);
    await expect(deleteVirtualEmployee(pool, { sessionId: manager, id: george, expectedVersion: version })).rejects.toEqual(refused("virtual_owner_only"));
    await expect(createVirtualEmployee(pool, { sessionId: manager, firstName: "Paul", lastName: "Reyes", startsOn: day(0), stores: [{ location_id: A, hourly_rate: 10 }] })).rejects.toEqual(refused("virtual_access"));
    await setVirtualRights(pool, { sessionId: owner, locationId: A, membershipId: managerMember, rights: ["add"] });
    await expect(createVirtualEmployee(pool, { sessionId: manager, firstName: "Paul", lastName: "Reyes", startsOn: day(0), stores: [{ location_id: B, hourly_rate: 10 }] })).rejects.toEqual(refused("virtual_access"));
    await createVirtualEmployee(pool, { sessionId: manager, firstName: "Paul", lastName: "Reyes", startsOn: day(0), stores: [{ location_id: A, hourly_rate: 10 }] });
  });

  it("an entry for their shift keeps both names, only for someone allowed", async () => {
    const drop = (s: string, forEmployee: string) => createSafeDrop(pool, { sessionId: s, locationId: A, occurredAt: new Date(Date.now() - 60_000).toISOString().replace("Z", "+00:00"), shiftAssignmentId: null,
      category: "Reg Safe", amount: { currency: "USD", minorUnits: "42000" }, pncMachineId: null, forEmployee, idempotencyKey: randomUUID() });
    await expect(drop(manager, georgeA)).rejects.toEqual(refused("virtual_shift_right"));
    await setVirtualRights(pool, { sessionId: owner, locationId: A, membershipId: managerMember, rights: ["shifts"] });
    await expect(drop(manager, omarRel)).rejects.toEqual(refused("virtual_shift_right"));
    await expect(drop(omar, georgeA)).rejects.toEqual(refused("virtual_access"));
    await drop(manager, georgeA);
    const entries = (await readTransactionsDay(pool, { sessionId: owner, locationId: A, businessDate: day(0), part: "safe_drops" })).entries;
    expect(entries).toMatchObject([{ author: "Dana", for_person: "Geo Miller" }]);
  });

  it("the rights end with the role", async () => {
    await changeMembership(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: managerMember, role: "manager", status: "suspended",
      expectedVersion: (await admin.query<{ version: number }>("SELECT version FROM bm.tenant_memberships WHERE id=$1", [managerMember])).rows[0]?.version ?? 0, idempotencyKey: randomUUID() });
    expect((await admin.query("SELECT 1 FROM bm.virtual_manager_rights WHERE membership_id=$1", [managerMember])).rowCount).toBe(0);
  });
});

describe("automatic clock in and out", () => {
  const onNow = async () => Object.fromEntries((await readAutoClock(pool, { sessionId: owner, locationId: A })).people.map((p) => [p.name, p.on]));
  it("switches one person or the whole store; virtual employees stay on", async () => {
    expect(await onNow()).toEqual({ Omar: false, "Geo Miller": true, "Paul Reyes": true });
    // The answer to a switch already shows it (the screen draws from it).
    expect((await setAutoClock(pool, { sessionId: owner, locationId: A, employeeLocationId: omarRel, on: true })).people.find((p) => p.employee_location_id === omarRel)?.on).toBe(true);
    expect((await onNow())["Omar"]).toBe(true);
    await setAutoClock(pool, { sessionId: partner, locationId: A, employeeLocationId: null, on: false });
    expect(await onNow()).toEqual({ Omar: false, "Geo Miller": true, "Paul Reyes": true });
    await expect(setAutoClock(pool, { sessionId: owner, locationId: A, employeeLocationId: georgeA, on: false })).rejects.toEqual(refused("auto_clock_virtual"));
    await expect(setAutoClock(pool, { sessionId: omar, locationId: A, employeeLocationId: omarRel, on: true })).rejects.toEqual(refused("virtual_access"));
    expect((await setAutoClock(pool, { sessionId: owner, locationId: A, employeeLocationId: null, on: true })).store).toBe(true);
    expect((await readMyAutoClock(pool, { sessionId: omar })).stores).toMatchObject([{ location_id: A }]);
  });

  it("a switch decides only shifts that start after it", async () => {
    await countAutomaticShifts(worker_);
    expect((await hoursDay(omarRel, day(-1)))?.status).toBe("missing");
    // As if it had been switched on three days ago.
    await admin.query("UPDATE bm.auto_clock_changes SET changed_at = now() - interval '36 hours' WHERE tenant_id=$1", [tenant]);
    await admin.query("DELETE FROM bm.auto_clock_changes WHERE tenant_id=$1 AND NOT enabled", [tenant]);
    await countAutomaticShifts(worker_);
    expect(await hoursDay(omarRel, day(-1))).toMatchObject({ status: "recorded", auto: true, paid_seconds: "14400" });
    expect((await hoursDay(omarRel, day(-2)))?.status).toBe("missing");
  });

  it("the employee asks to change a day; the owner decides", async () => {
    const id = await shiftOf(omarRel, day(-1));
    const ask = (what: "times" | "absent", times: readonly [string, string] | null) => askAutoClockDay(pool, { sessionId: omar, shiftId: id, what, startsAt: times?.[0] ?? null, endsAt: times?.[1] ?? null, reason: "Left early" });
    await expect(askAutoClockDay(pool, { sessionId: omar, shiftId: await shiftOf(georgeA, day(-1)), what: "absent", startsAt: null, endsAt: null, reason: "x" })).rejects.toEqual(refused("virtual_access"));
    const { id: askId } = await ask("times", [`${day(-1)}T16:00:00Z`, `${day(-1)}T18:00:00Z`]);
    await expect(ask("absent", null)).rejects.toEqual(refused("auto_clock_asked"));
    expect((await hoursDay(omarRel, day(-1)))?.paid_seconds).toBe("14400");
    expect((await listAutoClockAsks(pool, { sessionId: owner, locationId: A })).items).toMatchObject([{ id: askId, name: "Omar", what: "times", mine: false }]);
    await expect(decideAutoClockAsk(pool, { sessionId: omar, askId, approve: true })).rejects.toEqual(refused("virtual_access"));
    expect(await decideAutoClockAsk(pool, { sessionId: owner, askId, approve: true })).toEqual({ state: "approved" });
    expect((await hoursDay(omarRel, day(-1)))?.paid_seconds).toBe("7200");
    await expect(decideAutoClockAsk(pool, { sessionId: owner, askId, approve: false })).rejects.toEqual(refused("auto_clock_decided"));
  });

  it("refuses Clock in for a shift that is counted", async () => {
    const now = new Date(), from = new Date(now.getTime() - 60_000).toISOString().slice(0, 19), to = new Date(now.getTime() + 3_600_000).toISOString().slice(0, 19);
    await publish(A, [{ ...shift(omarRel, from.slice(0, 10)), localStartAt: from, localEndAt: to, resolvedStartAt: `${from}Z`, resolvedEndAt: `${to}Z` }, shift(georgeA, day(-2)), shift(georgeA, day(-1)), shift(georgeA, day(2)), shift(omarRel, day(-1), "16", "20")]);
    const id = await shiftOf(omarRel, from.slice(0, 10));
    await expect(startWorkClock(pool, { sessionId: omar, locationId: A, kind: "shift", sourceId: id, startedAt: null })).rejects.toEqual(refused("auto_clock_on"));
  });

  it("last week's automatic hours wait for the owner until checked", async () => {
    const last = new Date(Date.parse(`${monday(day(0))}T00:00:00Z`) - 5 * DAY).toISOString().slice(0, 10);
    await publish(A, [shift(georgeA, last)]);
    await countAutomaticShifts(worker_);
    const week = await readAutoClockWeek(pool, { sessionId: owner, locationId: A });
    expect(week.items.find((item) => item.employee_location_id === georgeA)).toMatchObject({ name: "Geo Miller", counted_seconds: "28800" });
    await checkAutoClockWeek(pool, { sessionId: owner, locationId: A, week: week.week ?? "" });
    expect((await readAutoClockWeek(pool, { sessionId: partner, locationId: A })).items).toEqual([]);
  });
});

describe("deleting", () => {
  it("takes them off every list and the schedule; hours and what is due stay payable", async () => {
    await publish(A, [shift(georgeA, day(2)), shift(georgeA, day(3))]);
    const summary = await readVirtualSummary(pool, { sessionId: owner, id: george });
    expect(summary).toMatchObject({ worked: true, shifts_ahead: 2 });
    await expect(deleteVirtualEmployee(pool, { sessionId: owner, id: george, expectedVersion: version - 1 })).rejects.toEqual(refused("virtual_version"));
    await deleteVirtualEmployee(pool, { sessionId: owner, id: george, expectedVersion: version });
    expect((await people()).map((p) => p.name)).toEqual(["Paul Reyes"]);
    expect((await admin.query("SELECT 1 FROM bm.shift_assignments a JOIN bm.schedule_versions v ON v.id=a.schedule_version_id AND v.status='published' WHERE employee_location_assignment_id=$1 AND a.state='published' AND resolved_start_at > now()", [georgeA])).rowCount).toBe(0);
    expect((await admin.query("SELECT 1 FROM bm.time_logs WHERE employee_location_assignment_id=$1 AND current_state='active'", [georgeA])).rowCount).toBeGreaterThan(0);
    const row = (await readTeamPay(pool, { sessionId: owner, locationId: A, mode: "range", from: day(-3), through: day(0) })).rows.find((r) => r.employee_location_id === georgeA);
    expect(Number(row?.paid_seconds)).toBeGreaterThan(0);
    await createPayout(pool, { sessionId: owner, locationId: A, occurredAt: new Date(Date.now() - 1000).toISOString().replace("Z", "+00:00"), shiftAssignmentId: null, method: "Cash", purpose: "Payroll",
      amount: { currency: "USD", minorUnits: "1000" }, paySubjectId: georgeA, idempotencyKey: randomUUID() });
  });
});
