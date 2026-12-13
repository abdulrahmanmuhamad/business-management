import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, applyLocationOperationsPreset, createScheduleVersion, publishScheduleVersion, assignLocation, closeTankComplianceMonths, createDatabasePool, createRegisterConnection, createTankGaugeConnection,
  createTenantFoundation, databaseErrorConstraint, provisionIdentity, provisionTenantPrimaryOwner, readFuelLedger, readTankCompliance, readTankGaugeLive,
  runFuelAutoFill, saveFuelLedgerDay, saveFuelLedgerSettings, setFuelLedgerStart, setManagerAccess, setTankGaugeFill
} from "@bm/database";
import { readVeederRootReplies, tankAlarmName, tankAlarmSerious } from "@bm/integrations";
// @ts-expect-error plain JavaScript test helper
import { answer } from "../support/veeder-root-simulator.mjs";

// Owner, 13 Dec 2026 (migration 266): the fuel table is filled from the tank gauge (closing, deliveries) and the register
// (gallons sold) after each business day; CSLD leak tests are kept and each month passes only when all of them passed.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL, workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined || workerUrl === undefined) throw new Error("Tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl), worker = createDatabasePool(workerUrl);
const tenant = randomUUID(), llc = randomUUID(), station = randomUUID(), TZ = "America/New_York";
let owner = "", manager = "", employee = "", ownerUser = "", ownerMember = "", managerMember = "", employeeMember = "";
let connection = "", registerConnection = "", today = "";
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), worker.end()]); });

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function refused(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (caught) { return databaseErrorConstraint(caught) ?? (caught as { code?: string }).code; }
  return undefined;
}
const shift = (d: string, days: number) => new Date(Date.parse(`${d}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const monthStart = (d: string, back: number) => { const x = new Date(`${d.slice(0, 7)}-01T12:00:00Z`); x.setUTCMonth(x.getUTCMonth() - back); return x.toISOString().slice(0, 10); };
const at = (local: string) => ({ sql: `($X::timestamp AT TIME ZONE '${TZ}')`, value: local });
async function reading(local: string, volumes: readonly [number, number]) {
  for (const [i, volume] of volumes.entries()) {
    await inspect.query(`INSERT INTO bm.tank_gauge_readings (tenant_id, connection_id, tank, read_at, volume) VALUES ($1,$2,$3,${at(local).sql.replace("$X", "$4")},$5)`,
      [tenant, connection, i + 1, local, volume]);
  }
}
async function sale(d: string, local: string, kind: string, lines: readonly Record<string, unknown>[]) {
  await inspect.query(`INSERT INTO bm.register_transactions (tenant_id, location_id, connection_id, source_key, occurred_at, business_date, kind, total_minor, lines)
    VALUES ($1,$2,$3,$4,${at(local).sql.replace("$X", "$5")},$6::date,$7,0,$8::jsonb)`, [tenant, station, registerConnection, randomUUID(), local, d, kind, JSON.stringify(lines)]);
}
const fuel = (grade: string, qty: string) => ({ type: "fuel", grade, description: grade, qty, amount_minor: 100 });
const day = async (d: string) => (await inspect.query<{ product: string; closing: number | null; sold: number | null; delivered_override: number | null }>(
  "SELECT product, closing, sold, delivered_override FROM bm.fuel_ledger_days WHERE tenant_id = $1 AND location_id = $2 AND business_date = $3 ORDER BY product", [tenant, station, d])).rows;
const notices = async (member: string) => (await inspect.query<{ target_type: string }>(
  "SELECT target_type FROM bm.notification_inbox WHERE tenant_id = $1 AND recipient_id = $2 AND kind = 'tank_compliance' ORDER BY sequence", [tenant, member])).rows.map((r) => r.target_type);

/** Employees enter Fuel during their shift: put the employee on shift now (local New York times). */
async function onShiftNow(relation: string) {
  const start = Math.floor(Date.now() / 1000) * 1000 - 3600_000, end = start + 8 * 3600_000;
  const utc = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");
  const parts = (ms: number) => Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  const local = (ms: number) => { const p = parts(ms); return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`; };
  const offset = (ms: number) => Math.round((Date.parse(`${local(ms)}Z`) - ms) / 1000);
  const draft = await createScheduleVersion(pool, { sessionId: owner, locationId: station, label: "Synthetic fill", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: owner, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: relation, localDate: local(start).slice(0, 10), localStartAt: local(start), localEndAt: local(end), resolvedStartAt: utc(start),
      resolvedEndAt: utc(end), startUtcOffsetSeconds: offset(start), endUtcOffsetSeconds: offset(end), responsibilities: ["operations"], overlapApproved: false }] });
}

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: llc, locationId: station, tenantName: "Synthetic fill", legalEntityName: "LLC [fill]",
    locationName: "Park [fill]", locationType: "gas_station", timezone: TZ, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `fill-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  ownerMember = (await inspect.query<{ id: string }>("SELECT id FROM bm.tenant_memberships WHERE tenant_id = $1 AND user_id = $2", [tenant, ownerUser])).rows[0]?.id ?? "";
  for (const role of ["manager", "employee"] as const) {
    const user = await provisionIdentity(pool, { email: `fill-${role}-${randomUUID()}@example.test`, name: role === "manager" ? "Manny" : "Eddie", emailVerified: true });
    const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
    const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: station, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    await applyLocationOperationsPreset(pool, { sessionId: owner, locationId: station, membershipId: member, kind: role, includeCancel: role === "manager",
      expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
    if (role === "manager") { manager = await session(user); managerMember = member; await setManagerAccess(pool, { sessionId: owner, locationId: station, membershipId: member, area: "operations", on: true }); }
    else { employee = await session(user); employeeMember = member; await onShiftNow(relation); }
  }
  today = (await readFuelLedger(pool, { sessionId: owner, locationId: station, throughDate: "2026-01-01" })).today;
  await saveFuelLedgerSettings(pool, { sessionId: owner, locationId: station, expectedVersion: 0, dieselEnabled: false, midMode: "split",
    capacities: { regular: 12000, premium: 10000, diesel: null, mid: null } });
  await setFuelLedgerStart(pool, { sessionId: owner, locationId: station, starts: (["regular", "premium"] as const).map((product) => ({ product, start_date: shift(today, -10), opening: 5000 })) });
  const page = await createTankGaugeConnection(pool, { sessionId: owner, locationId: station, gauge: "veeder_root", model: "tls4c", method: "network", label: "TLS4C",
    settings: { host: "192.168.1.50", port: 10001, poll_seconds: 300 }, secretsEnc: null, secretNames: [] });
  connection = page.created_id as string;
  const reg = await createRegisterConnection(pool, { sessionId: owner, locationId: station, system: "gilbarco_passport", collector: "ftp", label: "Front register",
    settings: { host: "192.168.31.11", port: 21, secure: "none", username: "BackOffice", folder: "", pattern: "*.xml", poll_seconds: 15 }, secretsEnc: "v1.synthetic-sealed-value-for-tests", secretNames: ["password"] });
  registerConnection = reg.created_id as string;
});

describe("filling the fuel table from the tank gauge and the register", () => {
  const dayA = () => shift(today, -3), dayB = () => shift(today, -2);

  it("only owners and managers turn it on", async () => {
    expect(await refused(setTankGaugeFill(pool, employee, station, connection, true))).toBeDefined();
    const page = await setTankGaugeFill(pool, owner, station, connection, true);
    expect(page.connections[0]).toMatchObject({ fill_table: true, fill_from: today });
    // Start three days back so the test has closed days to fill.
    await inspect.query("UPDATE bm.tank_gauge_connections SET fill_from = $3 WHERE tenant_id = $1 AND id = $2", [tenant, connection, dayA()]);
    await inspect.query(`INSERT INTO bm.tank_gauge_tanks (tenant_id, connection_id, tank, product_code, product, first_seen_at) VALUES
      ($1,$2,1,'1','regular', clock_timestamp() - interval '100 days'), ($1,$2,2,'2','premium', clock_timestamp() - interval '100 days')`, [tenant, connection]);
  });

  it("fills closing at the register's day close (else the cutoff), deliveries from the gauge and sold from the register, only empty cells", async () => {
    const a = dayA(), b = dayB();
    // Day A: the register closed the day at 23:10. The reading at 23:12 counts, not the one at midnight.
    await sale(a, `${a} 23:10`, "day_close", []);
    await reading(`${a} 23:12`, [5000.4, 3000]);
    await reading(`${shift(a, 1)} 00:00`, [4900, 2950]);
    await sale(a, `${a} 09:00`, "sale", [fuel("REGULAR", "812.6"), fuel("PREMIUM", "100")]);
    await sale(a, `${a} 10:00`, "refund", [fuel("PREMIUM", "10")]);
    await sale(a, `${a} 11:00`, "sale", [{ ...fuel("REGULAR", "50"), voided: true }]);
    // The gauge saw deliveries of both; staff entered the premium ticket, so only regular comes from the gauge.
    for (const [tank, product, end] of [[1, "regular", 6000], [2, "premium", 4000]] as const) {
      await inspect.query(`INSERT INTO bm.tank_gauge_deliveries (tenant_id, connection_id, location_id, tank, product, started_at, ended_at, business_date, start_volume, end_volume)
        VALUES ($1,$2,$3,$4,$5,${at("").sql.replace("$X", "$6")},${at("").sql.replace("$X", "$6")} + interval '30 minutes',$7::date,1000,$8)`,
        [tenant, connection, station, tank, product, `${a} 06:00`, a, end]);
    }
    await inspect.query(`INSERT INTO bm.fuel_ledger_deliveries (tenant_id, id, location_id, business_date, product, gross, net, created_by, updated_by)
      VALUES ($1, gen_random_uuid(), $2, $3, 'premium', 3010, 3000, $4, $4)`, [tenant, station, a, ownerUser]);
    // Day B: no day close from the register, so the business-day cutoff (midnight). Staff already counted regular.
    await reading(`${shift(b, 1)} 00:05`, [4100, 2800]);
    await sale(b, `${b} 12:00`, "sale", [fuel("REGULAR", "700"), fuel("KERO X", "5")]);
    await saveFuelLedgerDay(pool, { sessionId: owner, locationId: station, businessDate: b, entries: [{ product: "regular", field: "closing", value: 4321 }] });

    // The job is shared by every location; other tenants left in a reused test database may also have days due.
    expect(await runFuelAutoFill(worker, 500)).toBeGreaterThanOrEqual(2);
    expect(await day(a)).toEqual([
      { product: "mid", closing: null, sold: 0, delivered_override: null },
      { product: "premium", closing: 3000, sold: 90, delivered_override: null },
      { product: "regular", closing: 5000, sold: 813, delivered_override: 5000 }]);
    expect(await day(b)).toEqual([
      { product: "mid", closing: null, sold: 0, delivered_override: null },
      { product: "premium", closing: 2800, sold: 0, delivered_override: null },
      { product: "regular", closing: 4321, sold: 700, delivered_override: null }]);

    const live = await readTankGaugeLive(pool, owner, station);
    const daysSeen = (live.fill_days ?? []).filter((x) => x.business_date === a || x.business_date === b);
    expect(daysSeen.find((x) => x.business_date === a)).toMatchObject({ status: "filled", close_source: "register", problems: [] });
    expect(daysSeen.find((x) => x.business_date === b)).toMatchObject({ status: "partial", close_source: "cutoff" });
    expect(daysSeen.find((x) => x.business_date === b)?.problems.join(" ")).toContain("KERO X");
    expect(live.fills).toContainEqual(expect.objectContaining({ business_date: a, product: "regular", field: "delivered", value: 5000, source: "tank_gauge" }));
    expect(live.fills).toContainEqual(expect.objectContaining({ business_date: a, product: "regular", field: "sold", value: 813, source: "register" }));
    // The cell staff entered is not marked as filled.
    expect(live.fills?.some((x) => x.business_date === b && x.product === "regular" && x.field === "closing")).toBe(false);
  });

  it("running again changes nothing", async () => {
    const before = [await day(dayA()), await day(dayB())];
    await runFuelAutoFill(worker, 500);
    expect([await day(dayA()), await day(dayB())]).toEqual(before);
  });

  it("employees cannot change a filled cell; owners and managers can correct it", async () => {
    const a = dayA();
    expect(await refused(saveFuelLedgerDay(pool, { sessionId: employee, locationId: station, businessDate: a, entries: [{ product: "regular", field: "closing", value: 1 }] })))
      .toBe("fuel_auto_filled");
    expect(await refused(saveFuelLedgerDay(pool, { sessionId: employee, locationId: station, businessDate: a, entries: [{ product: "premium", field: "sold", value: 1 }] })))
      .toBe("fuel_auto_filled");
    // A cell the staff entered themselves stays theirs to fix.
    await saveFuelLedgerDay(pool, { sessionId: employee, locationId: station, businessDate: dayB(), entries: [{ product: "regular", field: "closing", value: 4322 }] });
    await saveFuelLedgerDay(pool, { sessionId: manager, locationId: station, businessDate: a, entries: [{ product: "regular", field: "closing", value: 4999 }] });
    expect((await day(a)).find((r) => r.product === "regular")?.closing).toBe(4999);
  });

  it("a day in a closed month is never filled", async () => {
    const old = monthStart(today, 3);
    await inspect.query("INSERT INTO bm.month_close_settings (tenant_id, starts_with, started_by) VALUES ($1, $2, $3)", [tenant, old, ownerUser]);
    try {
      const result = (await inspect.query<{ r: { status: string; problems: string[] } }>(
        "SELECT bm.fuel_auto_fill_day(c, $3::date) AS r FROM bm.tank_gauge_connections c WHERE c.tenant_id = $1 AND c.id = $2", [tenant, connection, shift(old, 4)])).rows[0]?.r;
      expect(result).toMatchObject({ status: "skipped", problems: ["The month is closed."] });
      expect(await day(shift(old, 4))).toEqual([]);
    } finally {
      await inspect.query("DELETE FROM bm.month_close_settings WHERE tenant_id = $1", [tenant]);
    }
  });
});

describe("tank compliance (CSLD leak tests by month)", () => {
  it("keeps every leak test; a failed CSLD result and a leak test alarm notify the owner and the manager, not employees", async () => {
    const last = monthStart(today, 1), twoBack = monthStart(today, 2);
    const local = (d: string, h: number) => new Date(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, 5, h, 2);
    const state = {
      clock: () => new Date(), deliveries: [], alarms: [{ tank: 1, code: 13 }],
      tanks: [1, 2].map((tank) => ({ tank, product: String(tank), volume: 5000, tcVolume: 5000, ullage: 1, height: 50, water: 0, temperature: 60, waterVolume: 0 })),
      csld: [{ tank: 1, code: "01" }, { tank: 2, code: "02" }],
      leakTests: [
        { tank: 1, kind: "02", type: "00", start: local(last, 21), hours: 6, volume: 6420.5, percent: 53.5, method: "csld" },
        { tank: 2, kind: "02", type: "00", start: local(last, 22), hours: 6, volume: 3400, percent: 34, method: "csld" },
        { tank: 1, kind: "02", type: "00", start: local(twoBack, 21), hours: 6, volume: 6000, percent: 50, method: "csld" }]
    };
    const read = readVeederRootReplies(Object.fromEntries((["i20100", "i20200", "i20500", "i25100", "i21200"] as const).map((c) => [c, answer(state, c)])));
    expect(read.problems).toEqual([]);
    const stored = { read_local: read.read_local, tanks: read.tanks, deliveries: read.deliveries, tests: read.tests,
      alarms: (read.alarms ?? []).map((x) => ({ tank: x.tank, code: x.code, name: tankAlarmName(x.code), serious: tankAlarmSerious(x.code) })) };
    await inspect.query("SELECT bm.tank_gauge_store($1, $2, NULL, $3::jsonb, NULL)", [tenant, connection, JSON.stringify(stored)]);
    // The same reading again adds nothing.
    await inspect.query("SELECT bm.tank_gauge_store($1, $2, NULL, $3::jsonb, NULL)", [tenant, connection, JSON.stringify(stored)]);
    const tests = (await inspect.query<{ tank: number; result: string; source: string; method: string }>(
      "SELECT tank, result, source, method FROM bm.tank_leak_tests WHERE tenant_id = $1 ORDER BY started_at, tank, source", [tenant])).rows;
    expect(tests).toHaveLength(5);
    expect(tests.filter((t) => t.source === "history")).toHaveLength(3);
    expect(tests).toContainEqual({ tank: 2, result: "failed", source: "csld_result", method: "csld" });
    expect(tests).toContainEqual(expect.objectContaining({ tank: 1, result: "failed", source: "alarm" }));
    // Tank 1's "pass" today is not kept separately: the history already has its tests.
    expect(tests.some((t) => t.source === "csld_result" && t.result === "passed")).toBe(false);
    expect(await notices(ownerMember)).toEqual(["tank_leak_test", "tank_leak_test"]);
    expect(await notices(managerMember)).toEqual(["tank_leak_test", "tank_leak_test"]);
    expect(await notices(employeeMember)).toEqual([]);
  });

  it("a month passes only when every tank was tested and every test passed; months that did not pass notify once", async () => {
    await closeTankComplianceMonths(worker);
    await closeTankComplianceMonths(worker);
    const months = (await inspect.query<{ month: string; status: string }>(
      "SELECT to_char(month, 'YYYY-MM-DD') AS month, status FROM bm.tank_compliance_months WHERE tenant_id = $1 ORDER BY month", [tenant])).rows;
    expect(months.find((m) => m.month === monthStart(today, 1))?.status).toBe("passed");
    expect(months.find((m) => m.month === monthStart(today, 2))?.status).toBe("missing");
    const notPassed = months.filter((m) => m.status !== "passed").length;
    expect(notPassed).toBeGreaterThan(0);
    expect((await notices(ownerMember)).filter((t) => t === "tank_compliance_month")).toHaveLength(notPassed);
    expect((await notices(managerMember)).filter((t) => t === "tank_compliance_month")).toHaveLength(notPassed);
    expect(await notices(employeeMember)).toEqual([]);

    const page = await readTankCompliance(pool, owner, station, 3);
    expect(page.months.map((m) => m.status)).toEqual(["failed", "passed", "missing"]);
    expect(page.months[0]?.current).toBe(true);
    expect(page.months[1]?.tanks.map((t) => [t.tank, t.status, t.tests.length])).toEqual([[1, "passed", 1], [2, "passed", 1]]);
    expect(page.months[2]?.tanks.map((t) => t.status)).toEqual(["passed", "missing"]);
    expect((await readTankCompliance(pool, manager, station, 1)).months).toHaveLength(1);
    expect(await refused(readTankCompliance(pool, employee, station, 1))).toBeDefined();
  });
});
