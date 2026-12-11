import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabasePool, createRegisterConnection, createTenantFoundation, databaseErrorConstraint, newRegisterPairingCode,
  pairRegisterDevice, provisionIdentity, provisionTenantPrimaryOwner, readRegisterIntakePolicy, receiveRegisterDocuments,
  withApplicationTransaction, type DatabasePool, type RegisterReceiveDoc
} from "@bm/database";
import { migrationChecksums } from "../../packages/database/scripts/migration-checksum.mjs";

const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL, runtimeUrl = process.env.TEST_DATABASE_URL;
if (migrationUrl === undefined || runtimeUrl === undefined) throw new Error("Isolated test URLs are required.");
const selected = new URL(migrationUrl);
if (!["127.0.0.1", "localhost", "[::1]"].includes(selected.hostname) || !selected.pathname.endsWith("_test")) {
  throw new Error("Register upgrade tests require a loopback disposable test database.");
}
const directory = resolve("packages/database/migrations"), databaseName = `bm263_${randomUUID().replaceAll("-", "")}_test`;
const cleanDatabaseName = `bm263_clean_${randomUUID().replaceAll("-", "")}_test`;
const admin = createDatabasePool(migrationUrl);
let inspect: DatabasePool, pool: DatabasePool, cleanInspect: DatabasePool, cleanPool: DatabasePool;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const tenant = randomUUID(), location = randomUUID(), otherTenant = randomUUID(), otherLocation = randomUUID();
let connection = "", token = "", device = "", otherConnection = "", otherToken = "", legacyBody = "", owner = "";
let priorMigrationHistory: unknown[] = [];
let upgradedMigrationHistory: { name: string; checksum: string; applied_at: Date }[] = [], replayedMigrationHistory: unknown[] = [];
let expectedMigrationInventory: { name: string; checksum: string }[] = [];
const transaction = (source: string, amount = 1000) => ({ source_key: source, occurred_local: "2026-12-10T09:00:00", kind: "sale",
  register_id: "1", cashier_id: "synthetic", total_minor: amount, tax_minor: 0, lines: [], tenders: [] });
const doc = (key: string, txs: readonly unknown[], extra: Partial<RegisterReceiveDoc> = {}): RegisterReceiveDoc =>
  ({ key, hash: hash(JSON.stringify(txs)), problem: null, transactions: txs, validation_profile: "strict-v1", ...extra });
const legacyDoc = (key: string, txs: readonly unknown[]): RegisterReceiveDoc => ({ key, hash: hash(JSON.stringify(txs)), problem: null, transactions: txs });

async function setting(enabled: boolean, conn = connection, t = tenant): Promise<void> {
  await inspect.query("UPDATE bm.register_intake_control SET enabled=$1 WHERE singleton", [enabled]);
  if (enabled) await inspect.query(`INSERT INTO bm.register_intake_allowlist(tenant_id,connection_id,enabled,approval_reference)
    VALUES($1,$2,true,'synthetic isolated acceptance only') ON CONFLICT(tenant_id,connection_id) DO UPDATE SET enabled=true`, [t, conn]);
}
async function refused(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (e) { return databaseErrorConstraint(e) ?? (e as { code?: string }).code; }
  return undefined;
}
async function waitForLock(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const blocked = await inspect.query<{ blocked: boolean }>(`SELECT EXISTS(SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
      WHERE a.datname=$1 AND NOT l.granted AND a.pid<>pg_backend_pid()) blocked`, [databaseName]);
    if (blocked.rows[0]?.blocked) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("Intake never reached the expected lock wait.");
}
async function applyThrough(target: DatabasePool, maximum: number): Promise<void> {
  await target.query("CREATE SCHEMA bm_migrations; CREATE TABLE bm_migrations.applied(name text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT transaction_timestamp())");
  for (const file of (await readdir(directory)).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/u.test(f) && Number(f.slice(0, 3)) <= maximum).sort()) {
    const source = await readFile(resolve(directory, file));
    await target.query("BEGIN");
    try {
      await target.query(source.toString("utf8"));
      await target.query("INSERT INTO bm_migrations.applied(name,checksum) VALUES($1,$2)", [file, migrationChecksums(source).checksum]);
      await target.query("COMMIT");
    } catch (e) { await target.query("ROLLBACK"); throw e; }
  }
}
function runMigrations(url: string): void {
  const target = new URL(url);
  if (target.hostname !== selected.hostname || !target.pathname.startsWith("/bm263_") || !target.pathname.endsWith("_test")) {
    throw new Error("Migration probe target is not this test's disposable fixture.");
  }
  const result = spawnSync(process.execPath, ["packages/database/scripts/migrate.mjs"], { cwd: process.cwd(),
    env: { ...process.env, MIGRATION_DATABASE_URL: url }, encoding: "utf8", timeout: 30_000, maxBuffer: 4_000_000 });
  if (result.status !== 0) throw new Error(`Migration runner failed: ${String(result.status)} ${result.stderr.slice(-1000)}`);
}
async function seed(t: string, loc: string): Promise<{ session: string; conn: string; key: string; deviceId: string }> {
  await createTenantFoundation(pool, { tenantId: t, legalEntityId: randomUUID(), locationId: loc, tenantName: "Synthetic intake263",
    legalEntityName: "Synthetic LLC263", locationName: "Synthetic register263", locationType: "gas_station", timezone: "America/New_York",
    currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const user = await provisionIdentity(pool, { email: `intake263-${randomUUID()}@example.test`, name: "Synthetic intake owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, t, user);
  const session = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`, [session, user, randomUUID(), t]);
  const created = await createRegisterConnection(pool, { sessionId: session, locationId: loc, system: "naxml_generic", collector: "folder",
    label: "Synthetic local intake", settings: { path: "/never-read-synthetic" }, secretsEnc: null, secretNames: [] });
  const conn = created.created_id as string, code = hash(randomUUID()), key = hash(randomUUID());
  await newRegisterPairingCode(pool, session, loc, conn, code);
  const paired = await pairRegisterDevice(pool, { codeHash: code, tokenHash: key, name: "Synthetic device", agentVersion: "1.0.0", platform: "synthetic" });
  return { session, conn, key, deviceId: paired.device_id };
}

beforeAll(async () => {
  expectedMigrationInventory = await Promise.all((await readdir(directory)).filter(f => /^\d{3}_[a-z0-9_]+\.sql$/u.test(f)).sort()
    .map(async name => ({ name, checksum: migrationChecksums(await readFile(resolve(directory, name))).checksum })));
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  await admin.query(`CREATE DATABASE "${cleanDatabaseName}"`);
  const fixtureMigrationUrl = new URL(migrationUrl); fixtureMigrationUrl.pathname = `/${databaseName}`;
  const fixtureRuntimeUrl = new URL(runtimeUrl); fixtureRuntimeUrl.pathname = `/${databaseName}`;
  inspect = createDatabasePool(fixtureMigrationUrl.toString()); pool = createDatabasePool(fixtureRuntimeUrl.toString());
  const upgradeUrl = fixtureMigrationUrl.toString();
  fixtureMigrationUrl.pathname = `/${cleanDatabaseName}`; fixtureRuntimeUrl.pathname = `/${cleanDatabaseName}`;
  cleanInspect = createDatabasePool(fixtureMigrationUrl.toString()); cleanPool = createDatabasePool(fixtureRuntimeUrl.toString());
  runMigrations(fixtureMigrationUrl.toString());
  await applyThrough(inspect, 262);
  ({ session: owner, conn: connection, key: token, deviceId: device } = await seed(tenant, location));
  const other = await seed(otherTenant, otherLocation); otherConnection = other.conn; otherToken = other.key;
  expect(await receiveRegisterDocuments(pool, token, [legacyDoc("before-upgrade", [transaction("before-upgrade")])])).toMatchObject({ added: 1 });
  legacyBody = (await inspect.query<{ prosrc: string }>("SELECT prosrc FROM pg_proc WHERE oid='bm.register_receive(text,jsonb)'::regprocedure")).rows[0]?.prosrc ?? "";
  priorMigrationHistory = (await inspect.query("SELECT name,checksum,applied_at FROM bm_migrations.applied ORDER BY name")).rows;
  runMigrations(upgradeUrl);
  upgradedMigrationHistory = (await inspect.query("SELECT name,checksum,applied_at FROM bm_migrations.applied ORDER BY name")).rows;
  runMigrations(upgradeUrl);
  replayedMigrationHistory = (await inspect.query("SELECT name,checksum,applied_at FROM bm_migrations.applied ORDER BY name")).rows;
}, 120_000);

afterAll(async () => {
  if (pool !== undefined) await pool.end(); if (inspect !== undefined) await inspect.end();
  if (cleanPool !== undefined) await cleanPool.end(); if (cleanInspect !== undefined) await cleanInspect.end();
  await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.query(`DROP DATABASE IF EXISTS "${cleanDatabaseName}" WITH (FORCE)`);
  await admin.end();
});

describe("POS-07 opt-in register intake safety", () => {
  it("clean installation leaves the gate off with an empty allowlist and no runtime configuration access", async () => {
    const state = await cleanInspect.query<{ enabled: boolean; entries: string }>(`SELECT enabled,(SELECT count(*) FROM bm.register_intake_allowlist) entries FROM bm.register_intake_control`);
    expect(state.rows).toEqual([{ enabled: false, entries: "0" }]);
    for (const table of ["register_intake_control", "register_intake_allowlist", "register_intake_exceptions"]) {
      expect(await refused(withApplicationTransaction(cleanPool, (c) => c.query(`SELECT * FROM bm.${table}`)))).toBe("42501");
      expect(await refused(withApplicationTransaction(cleanPool, (c) => c.query(`DELETE FROM bm.${table} WHERE false`)))).toBe("42501");
    }
    expect(await refused(withApplicationTransaction(cleanPool, (c) => c.query("SELECT bm.register_intake_context('unknown')")))).toBe("42501");
    expect(await refused(withApplicationTransaction(cleanPool, (c) => c.query("SELECT bm.register_receive_legacy_262('unknown','[]')")))).toBe("42501");
  });

  it("populated262 upgrade preserves old source body, rows and untagged behavior; tagged calls stay held while off", async () => {
    expect((await inspect.query<{ prosrc: string }>("SELECT prosrc FROM pg_proc WHERE oid='bm.register_receive_legacy_262(text,jsonb)'::regprocedure")).rows[0]?.prosrc).toBe(legacyBody);
    expect((await inspect.query("SELECT name,checksum,applied_at FROM bm_migrations.applied WHERE name<'263' ORDER BY name")).rows).toEqual(priorMigrationHistory);
    expect(priorMigrationHistory).toHaveLength(262);
    expect(expectedMigrationInventory.map(row => row.name)).toContain('263_register_intake_safety.sql');
    expect(upgradedMigrationHistory.map(({ name, checksum }) => ({ name, checksum }))).toEqual(expectedMigrationInventory);
    expect(replayedMigrationHistory).toEqual(upgradedMigrationHistory);
    expect((await inspect.query("SELECT 1 FROM bm.register_transactions WHERE tenant_id=$1 AND source_key='before-upgrade'", [tenant])).rowCount).toBe(1);
    expect(await readRegisterIntakePolicy(pool, token)).toBe(false);
    expect(await receiveRegisterDocuments(pool, token, [{ ...legacyDoc("legacy-partial", [transaction("legacy-partial")]), problem: "synthetic legacy parser problem" }])).toMatchObject({ accepted: ["legacy-partial"], added: 1 });
    expect(await receiveRegisterDocuments(pool, token, [doc("held-off", [transaction("held-off")])])).toMatchObject({ accepted: [], added: 0 });
  });

  it("requires both the global gate and exact tenant/connection allowlist; unknown tokens disclose nothing", async () => {
    await setting(true);
    expect(await readRegisterIntakePolicy(pool, token)).toBe(true);
    expect(await readRegisterIntakePolicy(pool, otherToken)).toBe(false);
    expect(await refused(readRegisterIntakePolicy(pool, hash("unknown")))).toBe("register_device");
    expect(await receiveRegisterDocuments(pool, otherToken, [doc("other-held", [transaction("other-held")])])).toMatchObject({ accepted: [], added: 0 });
    expect(await receiveRegisterDocuments(pool, token, [legacyDoc("old-caller-held", [transaction("old-caller-held")])])).toMatchObject({ accepted: [], added: 0 });
    expect(await receiveRegisterDocuments(pool, token, [doc("unknown-profile", [transaction("unknown-profile")], { validation_profile: "other" as "strict-v1" })])).toMatchObject({ accepted: [], added: 0 });
    expect((await inspect.query("SELECT 1 FROM bm.register_transactions WHERE tenant_id=$1 AND source_key='other-held'", [otherTenant])).rowCount).toBe(0);
  });

  it("classifies every new column for exports without exporting global activation or private fingerprints", async () => {
    await inspect.query("SELECT bm.customer_export_assert_coverage()");
    const classification = await inspect.query<{ table_name: string; row_scope: string; excluded_fields: string[] }>(`SELECT table_name,row_scope,excluded_fields FROM bm.customer_export_registry
      WHERE table_name IN('register_intake_control','register_intake_allowlist','register_intake_exceptions') ORDER BY table_name`);
    expect(classification.rows).toEqual([
      { table_name: "register_intake_allowlist", row_scope: "tenant", excluded_fields: ["approval_reference"] },
      { table_name: "register_intake_control", row_scope: "excluded", excluded_fields: [] },
      { table_name: "register_intake_exceptions", row_scope: "tenant", excluded_fields: ["doc_key_hash", "content_hash", "source_key_hash"] }
    ]);
  });

  it("quarantines a parser problem without raw text and coalesces retry evidence", async () => {
    const broken = doc("private-source-name", [transaction("must-not-post")], { problem: "DO NOT STORE synthetic-secret-or-card" });
    for (let i = 0; i < 2; i++) expect(await receiveRegisterDocuments(pool, token, [broken])).toMatchObject({ accepted: [], added: 0 });
    const failures = await inspect.query<{ attempts: number; reason: string; first_device_id: string }>("SELECT attempts,reason,first_device_id FROM bm.register_intake_exceptions WHERE tenant_id=$1 AND doc_key_hash=$2", [tenant, hash(broken.key)]);
    expect(failures.rows).toEqual([{ attempts: 2, reason: "parser_problem", first_device_id: device }]);
    const activity = await inspect.query<{ detail: string }>("SELECT detail FROM bm.register_activity WHERE tenant_id=$1 AND detail='Register intake needs attention (parser_problem).'", [tenant]);
    expect(activity.rows).toEqual([{ detail: "Register intake needs attention (parser_problem)." }]);
    expect((await inspect.query("SELECT 1 FROM bm.register_transactions WHERE tenant_id=$1 AND source_key='must-not-post'", [tenant])).rowCount).toBe(0);
  });

  it("commits good sibling documents while rolling back every row of a malformed document", async () => {
    const malformed = doc("atomic-bad", [transaction("rollback-first"), { ...transaction("invalid-second"), total_minor: "NaN" }]);
    const result = await receiveRegisterDocuments(pool, token, [malformed, doc("good-sibling", [transaction("good-sibling")])]);
    expect(result).toMatchObject({ accepted: ["good-sibling"], added: 1 });
    expect((await inspect.query("SELECT 1 FROM bm.register_transactions WHERE tenant_id=$1 AND source_key='rollback-first'", [tenant])).rowCount).toBe(0);
    expect((await inspect.query("SELECT 1 FROM bm.register_documents WHERE tenant_id=$1 AND doc_key='atomic-bad'", [tenant])).rowCount).toBe(0);
  });

  it("holds unknown fields, prepay/unknown semantics, bad tax/tenders and duplicate native keys", async () => {
    const bad = [
      { ...transaction("unknown-fields"), card_number: "DO-NOT-STORE" },
      { ...transaction("unknown-kind"), kind: "other" },
      { ...transaction("prepay"), lines: [{ type: "prepay", qty: "1", amount_minor: 1000 }] },
      { ...transaction("bad-tax"), tax_minor: null },
      { ...transaction("bad-tender"), tenders: [{ type: "cash", amount_minor: "1e3" }] },
      { ...transaction("bad-clock"), occurred_local: "2026-02-30T09:00:00" }
    ];
    for (const [i, value] of bad.entries()) expect(await receiveRegisterDocuments(pool, token, [doc(`invalid-${i}`, [value])])).toMatchObject({ accepted: [], added: 0 });
    expect(await receiveRegisterDocuments(pool, token, [doc("duplicate-native-in-file", [transaction("repeated"), transaction("repeated")])])).toMatchObject({ accepted: [], added: 0 });
  });

  it("lost acknowledgements, renames and concurrent replay produce one native effect", async () => {
    const request = doc("replay", [transaction("replay-source")]);
    const results = await Promise.all([receiveRegisterDocuments(pool, token, [request]), receiveRegisterDocuments(pool, token, [request])]);
    expect(results.reduce((n, r) => n + r.added, 0)).toBe(1);
    expect(results.reduce((n, r) => n + r.duplicates, 0)).toBe(1);
    expect(await receiveRegisterDocuments(pool, token, [{ ...request, key: "replay-renamed" }])).toMatchObject({ accepted: ["replay-renamed"], added: 0 });
    expect((await inspect.query("SELECT 1 FROM bm.register_transactions WHERE tenant_id=$1 AND source_key='replay-source'", [tenant])).rowCount).toBe(1);
  });

  it("detects changed native facts and preserves the previous version without partial inserts or acknowledgement", async () => {
    const result = await receiveRegisterDocuments(pool, token, [doc("correction", [transaction("correction-prefix"), transaction("replay-source", 9999)])]);
    expect(result).toMatchObject({ accepted: [], added: 0 });
    expect((await inspect.query<{ total_minor: string }>("SELECT total_minor FROM bm.register_transactions WHERE tenant_id=$1 AND source_key='replay-source'", [tenant])).rows).toEqual([{ total_minor: "1000" }]);
    expect((await inspect.query("SELECT 1 FROM bm.register_transactions WHERE tenant_id=$1 AND source_key='correction-prefix'", [tenant])).rowCount).toBe(0);
    expect((await inspect.query<{ source_key_hash: string }>("SELECT source_key_hash FROM bm.register_intake_exceptions WHERE tenant_id=$1 AND reason='source_correction_conflict'", [tenant])).rows).toEqual([{ source_key_hash: hash("replay-source") }]);
  });

  it("never changes an acknowledged document interpretation under the same key/hash", async () => {
    const original = doc("fixed-document", [transaction("fixed-document-original")]);
    expect(await receiveRegisterDocuments(pool, token, [original])).toMatchObject({ added: 1 });
    const appended = { ...original, transactions: [...original.transactions, transaction("hidden-appended-sale")] };
    const replaced = { ...original, transactions: [transaction("hidden-replacement-sale")] };
    for (const changed of [appended, replaced]) expect(await receiveRegisterDocuments(pool, token, [changed])).toMatchObject({ accepted: [], added: 0, duplicates: 0 });
    expect((await inspect.query("SELECT source_key FROM bm.register_transactions WHERE tenant_id=$1 AND source_key LIKE 'hidden-%'", [tenant])).rows).toEqual([]);
    expect(await receiveRegisterDocuments(pool, token, [original])).toMatchObject({ accepted: ["fixed-document"], added: 0, duplicates: 1 });
  });

  it("a killed gate never reclassifies tagged facts into legacy intake", async () => {
    expect(await readRegisterIntakePolicy(pool, token)).toBe(true);
    await setting(false);
    expect(await readRegisterIntakePolicy(pool, token)).toBe(true);
    expect(await receiveRegisterDocuments(pool, token, [doc("after-kill", [transaction("after-kill")])])).toMatchObject({ accepted: [], added: 0 });
    expect(await receiveRegisterDocuments(pool, token, [legacyDoc("old-after-kill", [transaction("old-after-kill")])])).toMatchObject({ accepted: [], added: 0 });
    await setting(true);
  });

  it("strict designation survives per-connection disable and cannot be deleted, retargeted or truncated", async () => {
    await inspect.query("UPDATE bm.register_intake_allowlist SET enabled=false WHERE tenant_id=$1 AND connection_id=$2", [tenant, connection]);
    expect(await readRegisterIntakePolicy(pool, token)).toBe(true);
    expect(await receiveRegisterDocuments(pool, token, [legacyDoc("disabled-old-parser", [transaction("disabled-old-parser")])])).toMatchObject({ accepted: [], added: 0 });
    expect(await receiveRegisterDocuments(pool, token, [doc("disabled-strict-parser", [transaction("disabled-strict-parser")])])).toMatchObject({ accepted: [], added: 0 });
    expect(await refused(inspect.query("DELETE FROM bm.register_intake_allowlist WHERE tenant_id=$1 AND connection_id=$2", [tenant, connection]))).toBe("register_intake_designation");
    expect(await refused(inspect.query("UPDATE bm.register_intake_allowlist SET connection_id=$3 WHERE tenant_id=$1 AND connection_id=$2", [tenant, connection, randomUUID()]))).toBe("register_intake_designation");
    expect(await refused(inspect.query("TRUNCATE bm.register_intake_allowlist"))).toBe("register_intake_designation");
    await setting(true);
  });

  it("rechecks kill and activation committed while waiting on the configuration fence", async () => {
    const locker = await inspect.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("UPDATE bm.register_intake_control SET enabled=false WHERE singleton");
      const killed = receiveRegisterDocuments(pool, token, [doc("kill-wait", [transaction("kill-wait")])]);
      await waitForLock(); await locker.query("COMMIT");
      expect(await killed).toMatchObject({ accepted: [], added: 0 });
      await locker.query("BEGIN");
      await locker.query("UPDATE bm.register_intake_control SET enabled=true WHERE singleton");
      const activated = receiveRegisterDocuments(pool, token, [legacyDoc("activation-wait", [transaction("activation-wait")])]);
      await waitForLock(); await locker.query("COMMIT");
      expect(await activated).toMatchObject({ accepted: [], added: 0 });
    } finally { await locker.query("ROLLBACK"); locker.release(); }
  });

  it("tenant spoofing fields are rejected and the same native key in another allowed customer remains isolated", async () => {
    await setting(true, otherConnection, otherTenant);
    expect(await receiveRegisterDocuments(pool, otherToken, [doc("other-same-key", [transaction("replay-source", 2000)])])).toMatchObject({ added: 1 });
    expect(await receiveRegisterDocuments(pool, token, [doc("forged-tenant", [{ ...transaction("forged"), tenant_id: otherTenant }])])).toMatchObject({ accepted: [], added: 0 });
    expect((await inspect.query<{ total_minor: string }>("SELECT total_minor FROM bm.register_transactions WHERE tenant_id=$1 AND source_key='replay-source'", [tenant])).rows).toEqual([{ total_minor: "1000" }]);
  });

  it("device revocation committed during a connection wait is rechecked before any protected effect", async () => {
    const locker = await inspect.connect();
    await locker.query("BEGIN");
    await locker.query("SELECT 1 FROM bm.register_connections WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [tenant, connection]);
    const waiting = refused(receiveRegisterDocuments(pool, token, [doc("revoked-while-waiting", [transaction("revoked-while-waiting")])]));
    try {
    await waitForLock();
    await locker.query("UPDATE bm.register_devices SET revoked_at=clock_timestamp(),revoked_by=(SELECT user_id FROM bm_auth.sessions WHERE id=$3) WHERE tenant_id=$1 AND id=$2", [tenant, device, owner]);
    await locker.query("COMMIT");
    expect(await waiting).toBe("register_device");
    expect(await refused(readRegisterIntakePolicy(pool, token))).toBe("register_device");
    expect((await inspect.query("SELECT 1 FROM bm.register_transactions WHERE tenant_id=$1 AND source_key='revoked-while-waiting'", [tenant])).rowCount).toBe(0);
    } finally { await locker.query("ROLLBACK"); locker.release(); }
  });
});
