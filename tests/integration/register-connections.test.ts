import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, createDatabasePool, createRegisterConnection, createTenantFoundation, databaseErrorConstraint, newRegisterPairingCode,
  pairRegisterDevice, provisionIdentity, provisionTenantPrimaryOwner, readRegisterDay, readRegisterPage, readRegisterSecretsEnc, receiveRegisterDocuments,
  registerDeviceContext, registerHeartbeat, removeRegisterDevice, saveRegisterConnection
} from "@bm/database";
import { readNaxmlJournal } from "@bm/integrations";

// Owner, 6 Dec 2026: live register connection (migration 241).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), llc = randomUUID(), station = randomUUID(), other = randomUUID();
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
let owner = "", employee = "";
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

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
const pjr = readFileSync(resolve(process.cwd(), "tests/fixtures/register/synthetic-pjr.xml"), "utf8");
const docOf = (key: string, content: string) => {
  const read = readNaxmlJournal(content, key);
  return { key, hash: hash(content), problem: read.problem, transactions: read.transactions };
};

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: llc, locationId: station, tenantName: "Synthetic register", legalEntityName: "LLC [register]",
    locationName: "Park [register]", locationType: "gas_station", timezone: "America/New_York", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `register-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  const employeeUser = await provisionIdentity(pool, { email: `register-employee-${randomUUID()}@example.test`, name: "Eddie", emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: employeeUser, role: "employee", idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: membership, locationId: station, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  employee = await session(employeeUser);
});

describe("live register connection", () => {
  let connection = "", token = "", version = 0;

  it("an owner saves a connection; passwords stay encrypted and are never on the page", async () => {
    const page = await createRegisterConnection(pool, { sessionId: owner, locationId: station, system: "gilbarco_passport", collector: "ftp", label: "Front register",
      settings: { host: "192.168.31.11", port: 21, secure: "none", username: "BackOffice", folder: "", pattern: "*.xml", poll_seconds: 15 },
      secretsEnc: "v1.synthetic-sealed-value-for-tests", secretNames: ["password"] });
    connection = page.created_id as string;
    const saved = page.connections.find((c) => c.id === connection);
    expect(saved).toMatchObject({ system: "gilbarco_passport", collector: "ftp", label: "Front register", state: "on", secret_names: ["password"], devices: [], today_count: 0 });
    expect(JSON.stringify(page)).not.toContain("synthetic-sealed");
    expect(await readRegisterSecretsEnc(pool, owner, station, connection)).toBe("v1.synthetic-sealed-value-for-tests");
    version = saved?.version ?? 0;
  });

  it("employees and other locations cannot see or change it", async () => {
    expect(await refused(readRegisterPage(pool, employee, station))).toBe("register_access");
    expect(await refused(readRegisterSecretsEnc(pool, employee, station, connection))).toBe("register_access");
    expect(await refused(readRegisterPage(pool, owner, other))).toBeDefined();
  });

  it("a pairing code works once, before it expires; the device key then reads the connection", async () => {
    await newRegisterPairingCode(pool, owner, station, connection, hash(`OLD1-CODE:${tenant}`));
    await newRegisterPairingCode(pool, owner, station, connection, hash(`ABCD-2345:${tenant}`));
    // A newer code withdraws the older one.
    expect(await refused(pairRegisterDevice(pool, { codeHash: hash(`OLD1-CODE:${tenant}`), tokenHash: hash("t0"), name: "x", agentVersion: "1.0.0", platform: "linux" }))).toBe("register_pairing");
    token = `bmc_${randomUUID()}`;
    const paired = await pairRegisterDevice(pool, { codeHash: hash(`ABCD-2345:${tenant}`), tokenHash: hash(token), name: "Store mini PC", agentVersion: "1.0.0", platform: "linux 6.8" });
    expect(paired).toMatchObject({ connection_id: connection, system: "gilbarco_passport", location_name: "Park [register]" });
    expect(await refused(pairRegisterDevice(pool, { codeHash: hash(`ABCD-2345:${tenant}`), tokenHash: hash("t2"), name: "x", agentVersion: "1.0.0", platform: "linux" }))).toBe("register_pairing");
    const ctx = await registerDeviceContext(pool, hash(token));
    expect(ctx).toMatchObject({ connection_id: connection, collector: "ftp", state: "on", secrets_enc: "v1.synthetic-sealed-value-for-tests" });
    expect(ctx.settings).toMatchObject({ host: "192.168.31.11", username: "BackOffice" });
    expect(await refused(registerDeviceContext(pool, hash("unknown")))).toBe("register_device");
    // Expired codes are refused.
    await newRegisterPairingCode(pool, owner, station, connection, hash(`EXPI-RED1:${tenant}`));
    await inspect.query("UPDATE bm.register_pairing_codes SET expires_at = clock_timestamp() - interval '1 second' WHERE code_hash = $1", [hash(`EXPI-RED1:${tenant}`)]);
    expect(await refused(pairRegisterDevice(pool, { codeHash: hash(`EXPI-RED1:${tenant}`), tokenHash: hash("t3"), name: "x", agentVersion: "1.0.0", platform: "linux" }))).toBe("register_pairing");
  });

  it("files become sales once; sending the same file again changes nothing", async () => {
    const first = await receiveRegisterDocuments(pool, hash(token), [docOf("PJR_1001.xml", pjr)]);
    expect(first).toMatchObject({ state: "on", accepted: ["PJR_1001.xml"], added: 4, duplicates: 0 });
    const again = await receiveRegisterDocuments(pool, hash(token), [docOf("PJR_1001.xml", pjr)]);
    expect(again).toMatchObject({ accepted: ["PJR_1001.xml"], added: 0, duplicates: 1 });
    // The same sales under another file name are not counted twice either.
    const renamed = await receiveRegisterDocuments(pool, hash(token), [docOf("copy.xml", pjr)]);
    expect(renamed).toMatchObject({ added: 0, duplicates: 0 });
    const broken = await receiveRegisterDocuments(pool, hash(token), [docOf("bad.xml", "<NAXML-POSJournal><JournalReport>")]);
    expect(broken.accepted).toEqual(["bad.xml"]);
    const page = await readRegisterPage(pool, owner, station);
    expect(page.connections[0]?.activity.some((a) => a.kind === "unreadable" && a.detail?.startsWith("bad.xml"))).toBe(true);
  });

  it("the day view adds up sales, tenders, fuel, departments and cashiers on the store's business date", async () => {
    const day = await readRegisterDay(pool, owner, station, "2026-12-02");
    expect(day.totals).toMatchObject({ sales: 1, refunds: 1, no_sales: 1, net_minor: 2486 - 229, tax_minor: 28, refunds_minor: -229, safe_drop_minor: 20000 });
    expect(day.tenders).toEqual(expect.arrayContaining([{ type: "credit", amount_minor: 2000 }, { type: "cash", amount_minor: 1000 - 514 - 229 }]));
    expect(day.fuel).toEqual([{ grade: "REG", volume: "6.252", amount_minor: 2000 }]);
    // The cancelled line (CHIPS) is not counted.
    expect(day.departments.find((d) => d.department === "SNACKS")).toBeUndefined();
    expect(day.departments.find((d) => d.department === "SODA")).toMatchObject({ count: 1, amount_minor: 458 - 229 });
    expect(day.cashiers).toEqual([{ cashier_id: "6", sales: 1, net_minor: 2257, refunds: 1, voids: 0, no_sales: 1 }]);
    expect(day.latest).toHaveLength(4);
    expect(JSON.stringify(day)).not.toMatch(/XXXX|JANE|AccountNumber/u);
    expect(await refused(readRegisterDay(pool, employee, station, "2026-12-02"))).toBe("register_access");
  });

  it("heartbeats record problems and recoveries; a paused connection takes nothing so the computer keeps the files", async () => {
    await registerHeartbeat(pool, { tokenHash: hash(token), agentVersion: "1.0.1", status: { files_seen: 3 }, problem: "No answer from 192.168.31.11:21." });
    await registerHeartbeat(pool, { tokenHash: hash(token), agentVersion: "1.0.1", status: { files_seen: 3 }, problem: null });
    let page = await readRegisterPage(pool, owner, station);
    const c = page.connections[0];
    expect(c?.devices[0]).toMatchObject({ name: "Store mini PC", agent_version: "1.0.1", online: true, last_error: null });
    expect(c?.activity.map((a) => a.kind)).toEqual(expect.arrayContaining(["problem", "recovered", "paired"]));
    page = await saveRegisterConnection(pool, { sessionId: owner, locationId: station, connectionId: connection, expectedVersion: version, label: "Front register",
      collector: "ftp", settings: c?.settings ?? {}, secretsEnc: null, secretNames: ["password"], state: "paused" });
    version = page.connections[0]?.version ?? 0;
    expect(await readRegisterSecretsEnc(pool, owner, station, connection)).toBe("v1.synthetic-sealed-value-for-tests");
    const held = await receiveRegisterDocuments(pool, hash(token), [docOf("later.xml", pjr.replaceAll("1001", "2001"))]);
    expect(held).toMatchObject({ state: "paused", accepted: [], added: 0 });
    expect(await refused(saveRegisterConnection(pool, { sessionId: owner, locationId: station, connectionId: connection, expectedVersion: version - 1, label: "x",
      collector: "ftp", settings: {}, secretsEnc: null, secretNames: [], state: "on" }))).toBe("register_version");
  });

  it("removing the store computer stops it at once; turning the connection off removes every device", async () => {
    const page = await readRegisterPage(pool, owner, station);
    const device = page.connections[0]?.devices[0]?.id as string;
    await removeRegisterDevice(pool, owner, station, connection, device);
    expect(await refused(registerDeviceContext(pool, hash(token)))).toBe("register_device");
    expect(await refused(registerHeartbeat(pool, { tokenHash: hash(token), agentVersion: "1.0.1", status: {}, problem: null }))).toBe("register_device");
    expect(await refused(receiveRegisterDocuments(pool, hash(token), []))).toBe("register_device");
    // A second computer, then the connection is turned off.
    await newRegisterPairingCode(pool, owner, station, connection, hash(`SECO-ND22:${tenant}`));
    const second = `bmc_${randomUUID()}`;
    await pairRegisterDevice(pool, { codeHash: hash(`SECO-ND22:${tenant}`), tokenHash: hash(second), name: "Backup", agentVersion: "1.0.0", platform: "windows" });
    await saveRegisterConnection(pool, { sessionId: owner, locationId: station, connectionId: connection, expectedVersion: version, label: "Front register",
      collector: "ftp", settings: {}, secretsEnc: null, secretNames: [], state: "off" });
    expect(await refused(registerDeviceContext(pool, hash(second)))).toBe("register_device");
    expect(await readRegisterSecretsEnc(pool, owner, station, connection)).toBeNull();
    expect(await refused(newRegisterPairingCode(pool, owner, station, connection, hash(`NEWC-ODE1:${tenant}`)))).toBe("register_off");
    // Sales already received stay.
    expect((await readRegisterDay(pool, owner, station, "2026-12-02")).totals.sales).toBe(1);
  });

  it("a location has at most three connections that are not off", async () => {
    const make = () => createRegisterConnection(pool, { sessionId: owner, locationId: station, system: "naxml_generic", collector: "folder", label: "Extra",
      settings: { path: "/mnt/x", pattern: "*.xml", poll_seconds: 15 }, secretsEnc: null, secretNames: [] });
    await make(); await make(); await make();
    expect(await refused(make())).toBe("register_limit");
  });
});
