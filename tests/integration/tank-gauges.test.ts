import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, applyLocationOperationsPreset, assignLocation, createDatabasePool, createTankGaugeConnection, createTenantFoundation, databaseErrorConstraint,
  newTankGaugePairingCode, pairRegisterDevice, pairTankGaugeDevice, personalNotification, provisionIdentity, provisionTenantPrimaryOwner, readTankGaugeLive,
  readTankGaugePage, readTankGaugeSecretsEnc, receiveTankGaugeReading, removeTankGaugeDevice, requestTankGaugeRead, saveTankGaugeConnection, saveTankGaugeTanks, setManagerAccess,
  tankGaugeDeviceContext, tankGaugeHeartbeat, type TankGaugeStoredReading
} from "@bm/database";
import { readVeederRootReplies, sealConnectorSecrets, tankAlarmName, tankAlarmSerious } from "@bm/integrations";
import { processOneTankGaugeTunnelRead } from "../../apps/worker/src/tank-gauge-tunnel.js";
// @ts-expect-error plain JavaScript test helper
import { answer, startVeederRootSimulator } from "../support/veeder-root-simulator.mjs";

// Owner, 12 Dec 2026: tank gauge connection (migration 265).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL, workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined || workerUrl === undefined) throw new Error("Tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl), worker = createDatabasePool(workerUrl);
const tenant = randomUUID(), llc = randomUUID(), station = randomUUID();
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
let owner = "", manager = "", employee = "", managerMember = "", employeeMember = "", ownerMember = "";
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
// Yesterday at the store: the Fuel page shows the gauge's deliveries of the last 14 days, so a fixed date would age out.
const gaugeDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(Date.now() - 86_400_000);
const at = (hour: number, minute: number) => { const [year = 0, month = 1, day = 1] = gaugeDay.split("-").map(Number); return new Date(year, month - 1, day, hour, minute); };
const clock = () => at(21, 5);
type SimState = { clock: () => Date; tanks: Record<string, unknown>[]; deliveries: Record<string, unknown>[]; alarms: { tank: number; code: number }[] };
const state: SimState = {
  clock, tanks: [
    { tank: 1, product: "1", volume: 6234.5, tcVolume: 6210.25, ullage: 5765.5, height: 52.31, water: 0.42, temperature: 58.7, waterVolume: 3.1 },
    { tank: 2, product: "3", volume: 3120.25, tcVolume: 3109.9, ullage: 6879.75, height: 34.8, water: 0, temperature: 59.1, waterVolume: 0 }],
  deliveries: [{ tank: 1, product: "1", start: at(6, 10), end: at(6, 42), startVolume: 1200, endVolume: 7190.5, startHeight: 14.2, endHeight: 58.9 }],
  alarms: [{ tank: 2, code: 5 }, { tank: 2, code: 11 }]
};
/** What the app saves from the simulated console's answers (the same steps the web route takes). */
function readingNow(): { reading: TankGaugeStoredReading; problem: string | null } {
  const read = readVeederRootReplies({ i20100: answer(state, "i20100"), i20200: answer(state, "i20200"), i20500: answer(state, "i20500") });
  return { reading: { read_local: read.read_local, tanks: read.tanks.map((t) => ({ ...t })), deliveries: read.deliveries.map((d) => ({ ...d })),
    alarms: read.alarms === null ? null : read.alarms.map((a) => ({ tank: a.tank, code: a.code, name: tankAlarmName(a.code), serious: tankAlarmSerious(a.code) })) },
    problem: read.problems.length > 0 ? read.problems.join(" ") : null };
}
const notices = async (member: string) => (await inspect.query<{ id: string; target_id: string }>(
  "SELECT id, target_id FROM bm.notification_inbox WHERE tenant_id = $1 AND recipient_id = $2 AND kind = 'tank_gauge_alarm' ORDER BY sequence", [tenant, member])).rows;

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: llc, locationId: station, tenantName: "Synthetic gauges", legalEntityName: "LLC [gauges]",
    locationName: "Park [gauges]", locationType: "gas_station", timezone: "America/New_York", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `gauge-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  ownerMember = (await inspect.query<{ id: string }>("SELECT id FROM bm.tenant_memberships WHERE tenant_id = $1 AND user_id = $2", [tenant, ownerUser])).rows[0]?.id ?? "";
  for (const role of ["manager", "employee"] as const) {
    const user = await provisionIdentity(pool, { email: `gauge-${role}-${randomUUID()}@example.test`, name: role === "manager" ? "Manny" : "Eddie", emailVerified: true });
    const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
    await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: station, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    await applyLocationOperationsPreset(pool, { sessionId: owner, locationId: station, membershipId: member, kind: role, includeCancel: role === "manager",
      expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
    // The owner switches Daily operations on for the manager (managers start with it off).
    if (role === "manager") { manager = await session(user); managerMember = member; await setManagerAccess(pool, { sessionId: owner, locationId: station, membershipId: member, area: "operations", on: true }); } else { employee = await session(user); employeeMember = member; }
  }
});

describe("tank gauge connection", () => {
  let connection = "", token = "", version = 0, device = "";

  it("an owner saves a network connection; the security code stays encrypted; one connection per location", async () => {
    const page = await createTankGaugeConnection(pool, { sessionId: owner, locationId: station, gauge: "veeder_root", model: "tls4c", method: "network", label: "TLS4C",
      settings: { host: "192.168.1.50", port: 10001, poll_seconds: 300 }, secretsEnc: "v1.synthetic-sealed-gauge-code", secretNames: ["security_code"] });
    connection = page.created_id as string;
    const saved = page.connections.find((c) => c.id === connection);
    expect(saved).toMatchObject({ gauge: "veeder_root", model: "tls4c", method: "network", state: "on", tunnel_address: null, secret_names: ["security_code"], devices: [], tanks: [] });
    expect(JSON.stringify(page)).not.toContain("synthetic-sealed");
    expect(await readTankGaugeSecretsEnc(pool, owner, station, connection)).toBe("v1.synthetic-sealed-gauge-code");
    version = saved?.version ?? 0;
    expect(await refused(createTankGaugeConnection(pool, { sessionId: manager, locationId: station, gauge: "veeder_root", model: "tls4c", method: "serial", label: "Again",
      settings: { serial_port: "/dev/ttyUSB0", baud: "9600", data_bits: "7", parity: "odd", stop_bits: "1", poll_seconds: 300 }, secretsEnc: null, secretNames: [] }))).toBe("tank_gauge_limit");
  });

  it("employees cannot see the settings, but see live levels on the Fuel page", async () => {
    expect(await refused(readTankGaugePage(pool, employee, station))).toBe("tank_gauge_access");
    expect(await refused(readTankGaugeSecretsEnc(pool, employee, station, connection))).toBe("tank_gauge_access");
    expect(await readTankGaugeLive(pool, employee, station)).toMatchObject({ connected: true, can_manage: false, tanks: [], deliveries: [], alarms: [] });
    expect((await readTankGaugePage(pool, manager, station)).connections).toHaveLength(1);
  });

  it("a tank gauge pairing code pairs once and is not a register code", async () => {
    await newTankGaugePairingCode(pool, owner, station, connection, hash(`TANK-2345:${tenant}`));
    expect(await refused(pairRegisterDevice(pool, { codeHash: hash(`TANK-2345:${tenant}`), tokenHash: hash(`reg:${tenant}`), name: "PC", agentVersion: "1.1.0", platform: "linux" }))).toBe("register_pairing");
    token = hash(`device:${tenant}`);
    const paired = await pairTankGaugeDevice(pool, { codeHash: hash(`TANK-2345:${tenant}`), tokenHash: token, name: "Back office Pi", agentVersion: "1.1.0", platform: "linux 6.1" });
    device = paired.device_id;
    expect(paired).toMatchObject({ connection_id: connection, gauge: "veeder_root", location_name: "Park [gauges]" });
    expect(await refused(pairTankGaugeDevice(pool, { codeHash: hash(`TANK-2345:${tenant}`), tokenHash: hash(`again:${tenant}`), name: "PC", agentVersion: "1.1.0", platform: "linux" }))).toBe("tank_gauge_pairing");
    expect(await tankGaugeDeviceContext(pool, token)).toMatchObject({ method: "network", state: "on", settings: { host: "192.168.1.50", port: 10001 }, secrets_enc: "v1.synthetic-sealed-gauge-code", read_now: false });
  });

  it("'Read now' reaches the store computer; a reading saves tanks, the delivery and alarms, and serious alarms send notices", async () => {
    await requestTankGaugeRead(pool, owner, station, connection);
    expect(await tankGaugeHeartbeat(pool, { tokenHash: token, agentVersion: "1.1.0", status: { reads_today: 0 }, problem: null })).toEqual({ state: "on", read_now: true });
    const { reading, problem } = readingNow();
    expect(problem).toBeNull();
    expect(await receiveTankGaugeReading(pool, token, reading, null)).toEqual({ state: "on", tanks: 2, deliveries_added: 1, alarms_raised: 1 });
    const page = (await readTankGaugePage(pool, owner, station)).connections[0];
    expect(page).toMatchObject({ read_requested_at: null, last_problem: null });
    expect(page?.last_read_at).not.toBeNull();
    expect(page?.tanks.map((t) => [t.tank, t.product_code, Number(t.volume)])).toEqual([[1, "1", 6234.5], [2, "3", 3120.25]]);
    expect(page?.activity.map((a) => a.kind)).toContain("first_reading");
    // Low product (05) is serious: owner and the manager who runs the station get a notice; employees do not. 11 is only a warning.
    expect(await notices(ownerMember)).toHaveLength(1);
    expect(await notices(managerMember)).toHaveLength(1);
    expect(await notices(employeeMember)).toHaveLength(0);
    const detail = await personalNotification(pool, { sessionId: owner, id: (await notices(ownerMember))[0]?.id ?? "" });
    expect(detail).toMatchObject({ kind: "tank_gauge_alarm", title: "Tank gauge alarm", done: false, href: `/operations?location=${station}&module=fuel` });
    expect(detail.summary_line).toContain("Low product alarm");
  });

  it("the same reading again changes nothing; a cleared alarm closes and its notice is done", async () => {
    const { reading } = readingNow();
    expect(await receiveTankGaugeReading(pool, token, reading, null)).toMatchObject({ deliveries_added: 0, alarms_raised: 0 });
    expect(await notices(ownerMember)).toHaveLength(1);
    state.alarms = [];
    await receiveTankGaugeReading(pool, token, readingNow().reading, null);
    const live = await readTankGaugeLive(pool, owner, station);
    expect(live.alarms).toEqual([]);
    expect(await personalNotification(pool, { sessionId: owner, id: (await notices(ownerMember))[0]?.id ?? "" })).toMatchObject({ done: true });
    const rows = await inspect.query("SELECT count(*)::int AS n FROM bm.tank_gauge_alarms WHERE tenant_id = $1 AND cleared_at IS NOT NULL", [tenant]);
    expect(rows.rows[0]).toEqual({ n: 2 });
  });

  it("owners set each tank's grade; the Fuel page shows the grades and the gauge's delivery", async () => {
    expect(await refused(saveTankGaugeTanks(pool, owner, station, connection, [{ tank: 7, product: "diesel", label: null }]))).toBe("tank_gauge_tanks");
    expect(await refused(saveTankGaugeTanks(pool, employee, station, connection, [{ tank: 1, product: "regular", label: null }]))).toBe("tank_gauge_access");
    await saveTankGaugeTanks(pool, owner, station, connection, [{ tank: 1, product: "regular", label: "Front 87" }, { tank: 2, product: "premium", label: null }]);
    const live = await readTankGaugeLive(pool, employee, station);
    expect(live.tanks?.map((t) => [t.tank, t.product, t.label])).toEqual([[1, "regular", "Front 87"], [2, "premium", null]]);
    expect(live.deliveries).toEqual([expect.objectContaining({ tank: 1, product: "regular", business_date: gaugeDay, entered: null })]);
    expect(Number(live.deliveries?.[0]?.gallons)).toBe(5990.5);
  });

  it("a problem is shown until the gauge answers again", async () => {
    await receiveTankGaugeReading(pool, token, { read_local: null, tanks: [], deliveries: [], alarms: null }, "Could not reach the gauge at 192.168.1.50:10001 (ECONNREFUSED).");
    expect((await readTankGaugeLive(pool, owner, station)).last_problem).toContain("ECONNREFUSED");
    await receiveTankGaugeReading(pool, token, readingNow().reading, null);
    const page = (await readTankGaugePage(pool, owner, station)).connections[0];
    expect(page?.last_problem).toBeNull();
    expect(page?.activity.map((a) => a.kind).slice(0, 2)).toEqual(["recovered", "problem"]);
  });

  it("paused accepts nothing; removing the store computer stops it", async () => {
    version = (await readTankGaugePage(pool, owner, station)).connections[0]?.version ?? 0;
    await saveTankGaugeConnection(pool, { sessionId: owner, locationId: station, connectionId: connection, expectedVersion: version, model: "tls4c", method: "network", label: "TLS4C",
      settings: { host: "192.168.1.50", port: 10001, poll_seconds: 300 }, secretsEnc: null, secretNames: ["security_code"], state: "paused" });
    expect(await receiveTankGaugeReading(pool, token, readingNow().reading, null)).toEqual({ state: "paused", tanks: 0, deliveries_added: 0, alarms_raised: 0 });
    await removeTankGaugeDevice(pool, owner, station, connection, device);
    expect(await refused(tankGaugeDeviceContext(pool, token))).toBe("tank_gauge_device");
  });

  it("moving to the secure tunnel gives an address; the worker reads the gauge there, never outside the tunnel network", async () => {
    const sim = await startVeederRootSimulator({ clock, securityCode: "QX12AB" }) as { port: number; received: string[]; close: () => Promise<void> };
    try {
      const secret = "synthetic-connector-secret-for-tests";
      const sealed = sealConnectorSecrets(secret, { security_code: "QX12AB" });
      version = (await readTankGaugePage(pool, owner, station)).connections[0]?.version ?? 0;
      const page = await saveTankGaugeConnection(pool, { sessionId: owner, locationId: station, connectionId: connection, expectedVersion: version, model: "tls4c", method: "tunnel",
        label: "TLS4C", settings: { router_public_key: "kS8fJ2gXg6rD0yWQm0p6bZ3yW7d8m1n2o3p4q5r6s7A=", port: sim.port, poll_seconds: 300 }, secretsEnc: sealed,
        secretNames: ["security_code"], state: "on" });
      const saved = page.connections[0];
      expect(saved?.tunnel_address).toMatch(/^10\.88\.\d+\.\d+$/u);
      expect(saved?.devices.every((d) => d.removed_at !== null)).toBe(true);
      await requestTankGaugeRead(pool, owner, station, connection);
      // The worker only connects inside the tunnel network: a reader that is pointed elsewhere never runs.
      const read = await processOneTankGaugeTunnelRead(worker, { network: "10.88.0.0/16", env: { REGISTER_KEY_SECRET: secret },
        reader: (o) => { expect(o.host).toBe(saved?.tunnel_address); expect(o.securityCode).toBe("QX12AB");
          return import("@bm/integrations").then((m) => m.readVeederRootTcp({ ...o, host: "127.0.0.1" })); } });
      expect(read).toEqual({ status: "read" });
      expect(sim.received).toEqual(["i20100", "i20200", "i20500", "i25100", "i21200"]);
      expect((await readTankGaugePage(pool, owner, station)).connections[0]).toMatchObject({ last_problem: null, read_requested_at: null });
      // Not due again until its interval passes.
      expect(await processOneTankGaugeTunnelRead(worker, { network: "10.88.0.0/16", env: { REGISTER_KEY_SECRET: secret } })).toEqual({ status: "idle" });
      await requestTankGaugeRead(pool, owner, station, connection);
      expect(await processOneTankGaugeTunnelRead(worker, { network: "192.168.0.0/16", env: { REGISTER_KEY_SECRET: secret }, reader: () => { throw new Error("must not run"); } }))
        .toEqual({ status: "problem" });
      expect((await readTankGaugeLive(pool, owner, station)).last_problem).toContain("outside the server's tunnel network");
    } finally { await sim.close(); }
  });

  it("the cloud way saves its details and reads nothing yet; turning off frees the tunnel address and clears alarms", async () => {
    version = (await readTankGaugePage(pool, owner, station)).connections[0]?.version ?? 0;
    const cloud = await saveTankGaugeConnection(pool, { sessionId: owner, locationId: station, connectionId: connection, expectedVersion: version, model: "tls4c", method: "cloud",
      label: "TLS4C", settings: { site_id: "SITE-1", poll_seconds: 300 }, secretsEnc: "v1.synthetic-sealed-api-key", secretNames: ["api_key"], state: "on" });
    expect(cloud.connections[0]).toMatchObject({ method: "cloud", tunnel_address: null });
    expect(await processOneTankGaugeTunnelRead(worker, { network: "10.88.0.0/16" })).toEqual({ status: "idle" });
    await saveTankGaugeConnection(pool, { sessionId: owner, locationId: station, connectionId: connection, expectedVersion: (cloud.connections[0]?.version ?? 0),
      model: "tls4c", method: "cloud", label: "TLS4C", settings: { site_id: "SITE-1", poll_seconds: 300 }, secretsEnc: null, secretNames: ["api_key"], state: "off" });
    expect(await readTankGaugeLive(pool, owner, station)).toEqual({ connected: false, can_manage: true });
  });
});
