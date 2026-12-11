import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, statfs, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptCustomerSetup, createDatabasePool, databaseErrorCode, enrollmentEmailEligible, provisionCustomerSetup,
  provisionIdentity, readCustomerSetup, readOperatorCustomerSetupRecovery, readOwnCustomerSetupReview,
  startCustomerSetup, startRecoverableCustomerSetup, withApplicationTransaction,
  type CustomerSetup, type CustomerSetupIntent, type DatabasePool
} from "@bm/database";
import { migrationChecksums } from "../../packages/database/scripts/migration-checksum.mjs";

const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL, runtimeUrl = process.env.TEST_DATABASE_URL;
if (migrationUrl === undefined || runtimeUrl === undefined) throw new Error("Isolated test URLs are required.");
const selected = new URL(migrationUrl);
if (!["127.0.0.1", "localhost", "[::1]"].includes(selected.hostname) || !selected.pathname.endsWith("_test")) {
  throw new Error("Onboarding recovery requires a loopback disposable test database.");
}
const admin = createDatabasePool(migrationUrl), suffix = randomUUID();
const upgradeName = `bm264_${randomUUID().replaceAll("-", "")}_test`, cleanName = `bm264_${randomUUID().replaceAll("-", "")}_test`;
let inspector: DatabasePool, runtime: DatabasePool, clean: DatabasePool, cleanRuntime: DatabasePool, fixtureRoot = "", fixtureMigrationUrl = "";
let opA: { user: string; session: string }, opB: { user: string; session: string }, stranger: { user: string; session: string };
let historical: CustomerSetup, historicalInput: CustomerSetupIntent, historicalStartBody = "";
let priorHistory: unknown[] = [], upgradedHistory: { name: string; checksum: string; applied_at: Date }[] = [], replayHistory: unknown[] = [];
let expectedMigrationInventory: { name: string; checksum: string }[] = [];
const historicalKey = `historical-${suffix}`;
const input = (label: string, email = `recovery-${randomUUID()}@example.test`): CustomerSetupIntent => ({
  owner_email: email, business_name: `Synthetic ${label} ${suffix}`, legal_name: `Synthetic ${label} LLC`,
  location_name: `Synthetic ${label} location`, location_type: "gas_station", timezone: "America/New_York",
  business_day_cutoff: "04:30", pnc_window_cutoff: "22:15"
});

async function refused(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (error) { return databaseErrorCode(error); }
  return undefined;
}
async function session(user: string, method = "passkey", lifetime = "4 hours"): Promise<string> {
  const id = randomUUID();
  await inspector.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at)
    VALUES($1,$2,$3,clock_timestamp()+$4::interval,$5,clock_timestamp())`, [id, user, randomUUID(), lifetime, method]);
  return id;
}
async function identity(label: string, operator = false, verified = true): Promise<{ user: string; session: string }> {
  const user = await provisionIdentity(runtime, { email: `recovery-${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: verified });
  if (operator) await inspector.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)", [user]);
  return { user, session: await session(user) };
}
async function allow(users: readonly string[]): Promise<void> {
  for (const user of users) await inspector.query(`INSERT INTO bm.customer_onboarding_recovery_users(user_id,enabled)
    VALUES($1,true) ON CONFLICT(user_id) DO UPDATE SET enabled=true`, [user]);
}
async function waitForBlocked(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const blocked = await inspector.query<{ blocked: boolean }>(`SELECT EXISTS(SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
      WHERE a.datname=$1 AND NOT l.granted AND a.pid<>pg_backend_pid()) blocked`, [upgradeName]);
    if (blocked.rows[0]?.blocked) return;
    await new Promise(r => setTimeout(r, 5));
  }
  throw new Error("Expected isolated recovery command did not reach its lock wait.");
}
function runMigrations(sourceRoot: string, targetUrl: string): void {
  const target = new URL(targetUrl);
  if (target.hostname !== selected.hostname || ![upgradeName, cleanName].includes(target.pathname.slice(1))) {
    throw new Error("Unexpected migration rehearsal target.");
  }
  const result = spawnSync(process.execPath, [join(sourceRoot, "packages/database/scripts/migrate.mjs")], {
    cwd: sourceRoot, env: { ...process.env, MIGRATION_DATABASE_URL: targetUrl }, encoding: "utf8", timeout: 30_000, maxBuffer: 4_000_000
  });
  if (result.status !== 0) throw new Error(`Migration runner failed: ${String(result.status)} ${result.stderr.slice(-1500)}`);
}

beforeAll(async () => {
  const directory = resolve('packages/database/migrations');
  expectedMigrationInventory = await Promise.all((await readdir(directory)).filter(f => /^\d{3}_[a-z0-9_]+\.sql$/u.test(f)).sort()
    .map(async name => ({ name, checksum: migrationChecksums(await readFile(join(directory, name))).checksum })));
  const artifactParent = resolve(".local", "customer-onboarding-recovery"); await mkdir(artifactParent, { recursive: true });
  const disk = await statfs(artifactParent, { bigint: true });
  if (disk.bavail * disk.bsize < 1_073_741_824n) throw new Error("Workspace lacks the isolated migration rehearsal reserve.");
  fixtureRoot = await mkdtemp(join(artifactParent, "source263-"));
  const scripts = join(fixtureRoot, "packages/database/scripts"), migrations = join(fixtureRoot, "packages/database/migrations");
  await mkdir(scripts, { recursive: true }); await mkdir(migrations, { recursive: true });
  for (const file of ["migrate.mjs", "migration-checksum.mjs"]) await copyFile(resolve("packages/database/scripts", file), join(scripts, file));
  for (const file of (await readdir(resolve("packages/database/migrations"))).filter(f => /^\d{3}_[a-z0-9_]+\.sql$/u.test(f) && Number(f.slice(0, 3)) <= 263)) {
    await copyFile(resolve("packages/database/migrations", file), join(migrations, file));
  }
  await symlink(resolve("packages/database/node_modules"), join(fixtureRoot, "packages/database/node_modules"), process.platform === "win32" ? "junction" : "dir");
  await admin.query(`CREATE DATABASE "${upgradeName}"`); await admin.query(`CREATE DATABASE "${cleanName}"`);
  const upgrade = new URL(migrationUrl), app = new URL(runtimeUrl); upgrade.pathname = `/${upgradeName}`; app.pathname = `/${upgradeName}`;
  fixtureMigrationUrl = upgrade.toString(); inspector = createDatabasePool(fixtureMigrationUrl); runtime = createDatabasePool(app.toString());
  const empty = new URL(migrationUrl), emptyApp = new URL(runtimeUrl); empty.pathname = `/${cleanName}`; emptyApp.pathname = `/${cleanName}`;
  clean = createDatabasePool(empty.toString()); cleanRuntime = createDatabasePool(emptyApp.toString());
  runMigrations(fixtureRoot, fixtureMigrationUrl);
  opA = await identity("operator-a", true); opB = await identity("operator-b", true); stranger = await identity("unrelated");
  historicalInput = input("historical"); historical = await startCustomerSetup(runtime, opA.session, historicalInput, historicalKey);
  priorHistory = (await inspector.query("SELECT name,checksum,applied_at FROM bm_migrations.applied ORDER BY name")).rows;
  historicalStartBody = (await inspector.query<{ prosrc: string }>("SELECT prosrc FROM pg_proc WHERE oid='bm.customer_setup_start(uuid,jsonb,text)'::regprocedure")).rows[0]?.prosrc ?? "";
  runMigrations(process.cwd(), fixtureMigrationUrl);
  upgradedHistory = (await inspector.query("SELECT name,checksum,applied_at FROM bm_migrations.applied ORDER BY name")).rows;
  runMigrations(process.cwd(), fixtureMigrationUrl);
  replayHistory = (await inspector.query("SELECT name,checksum,applied_at FROM bm_migrations.applied ORDER BY name")).rows;
  runMigrations(process.cwd(), empty.toString());
}, 120_000);

afterAll(async () => {
  for (const pool of [runtime, inspector, cleanRuntime, clean]) if (pool !== undefined) await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${upgradeName}" WITH (FORCE)`);
  await admin.query(`DROP DATABASE IF EXISTS "${cleanName}" WITH (FORCE)`); await admin.end();
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true });
});

describe("SAAS-01 atomic onboarding recovery", () => {
  it("clean install is off/empty; populated263 upgrade and exact runner replay preserve prior source/history", async () => {
    expect((await clean.query("SELECT enabled,(SELECT count(*)::int FROM bm.customer_onboarding_recovery_users) users FROM bm.customer_onboarding_recovery_control")).rows).toEqual([{ enabled: false, users: 0 }]);
    expect(priorHistory).toHaveLength(263);
    expect(expectedMigrationInventory.map(row => row.name)).toContain('264_customer_onboarding_recovery.sql');
    expect(upgradedHistory.map(({ name, checksum }) => ({ name, checksum }))).toEqual(expectedMigrationInventory);
    expect(replayHistory).toEqual(upgradedHistory);
    expect((await inspector.query("SELECT name,checksum,applied_at FROM bm_migrations.applied WHERE name<'264' ORDER BY name")).rows).toEqual(priorHistory);
    expect((await inspector.query<{ prosrc: string }>("SELECT prosrc FROM pg_proc WHERE oid='bm.customer_setup_start(uuid,jsonb,text)'::regprocedure")).rows[0]?.prosrc).toBe(historicalStartBody);
    expect(await readCustomerSetup(runtime, opA.session, historical.id)).toEqual(historical);
    expect(await startCustomerSetup(runtime, opA.session, historicalInput, historicalKey)).toEqual(historical);
  });

  it("new controls/aliases have no runtime direct access and are explicitly excluded from tenant exports", async () => {
    for (const table of ["customer_onboarding_recovery_control", "customer_onboarding_recovery_users", "customer_setup_recovery_receipts"]) {
      expect(await refused(withApplicationTransaction(cleanRuntime, c => c.query(`SELECT * FROM bm.${table}`)))).toBe("42501");
      expect(await refused(withApplicationTransaction(cleanRuntime, c => c.query(`DELETE FROM bm.${table} WHERE false`)))).toBe("42501");
    }
    await clean.query("SELECT bm.customer_export_assert_coverage()");
    expect((await clean.query<{ row_scope: string }>("SELECT row_scope FROM bm.customer_export_registry WHERE table_name=ANY($1::text[])", [["customer_onboarding_recovery_control", "customer_onboarding_recovery_users", "customer_setup_recovery_receipts"]])).rows.map(r => r.row_scope)).toEqual(["excluded", "excluded", "excluded"]);
  });

  it("requires both global and actual-user gates before any account/setup mutation", async () => {
    const body = input("gate-refusal");
    expect(await refused(startRecoverableCustomerSetup(runtime, opA.session, body, randomUUID()))).toBe("BM404");
    await inspector.query("UPDATE bm.customer_onboarding_recovery_control SET enabled=true WHERE singleton");
    expect(await refused(startRecoverableCustomerSetup(runtime, opA.session, body, randomUUID()))).toBe("BM404");
    expect((await inspector.query("SELECT id FROM bm_auth.users WHERE email=$1", [body.owner_email])).rows).toEqual([]);
    await allow([opA.user, opB.user, stranger.user]);
  });

  it("recovers an existing immutable source intent under a new key with canonical key and exact calendar", async () => {
    const alias = randomUUID();
    const recovered = await startRecoverableCustomerSetup(runtime, opA.session, { ...historicalInput, owner_email: historicalInput.owner_email.toUpperCase(), business_name: ` ${historicalInput.business_name} ` }, alias);
    expect(recovered.setup).toEqual(historical); expect(recovered.command_key).toBe(historicalKey);
    expect(recovered.intent).toEqual({ ...historicalInput, business_day_cutoff: "04:30:00", pnc_window_cutoff: "22:15:00" });
    expect(recovered.intent_sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(await startRecoverableCustomerSetup(runtime, opA.session, historicalInput, alias)).toEqual(recovered);
    expect(await refused(startRecoverableCustomerSetup(runtime, opA.session, { ...historicalInput, business_day_cutoff: "05:00" }, alias))).toBe("BM409");
    expect((await inspector.query("SELECT count(*)::int n FROM bm.customer_setups WHERE operator_user_id=$1 AND intent_sha256=$2", [opA.user, recovered.intent_sha256])).rows[0]?.n).toBe(1);
  });

  it("converges concurrent same/new keys to one setup and one original owner enrollment", async () => {
    const body = input("concurrent"), key = randomUUID();
    const results = await Promise.all([startRecoverableCustomerSetup(runtime, opA.session, body, key),
      startRecoverableCustomerSetup(runtime, opA.session, body, key), startRecoverableCustomerSetup(runtime, opA.session, body, randomUUID())]);
    expect(new Set(results.map(r => r.setup.id)).size).toBe(1); expect(results[1]).toEqual(results[0]);
    expect((await inspector.query("SELECT count(*)::int n FROM bm_auth.users WHERE email=$1", [body.owner_email])).rows[0]?.n).toBe(1);
    expect(await enrollmentEmailEligible(runtime, body.owner_email)).toBe(true);
  });

  it("validates before any owner insertion and rejects changed canonical/alias bodies", async () => {
    const invalid = input("invalid-before-create");
    expect(await refused(startRecoverableCustomerSetup(runtime, opA.session, { ...invalid, business_day_cutoff: "25:00" }, randomUUID()))).toBe("BM422");
    expect((await inspector.query("SELECT id FROM bm_auth.users WHERE email=$1", [invalid.owner_email])).rows).toEqual([]);
    expect(await refused(startRecoverableCustomerSetup(runtime, opA.session, { ...historicalInput, timezone: "UTC" }, historicalKey))).toBe("BM409");
  });

  it("holds ambiguous historical duplicates without deleting or choosing among them", async () => {
    const body = input("ambiguous"), a = await startCustomerSetup(runtime, opA.session, body, randomUUID()), b = await startCustomerSetup(runtime, opA.session, body, randomUUID());
    expect(a.id).not.toBe(b.id);
    expect(await refused(startRecoverableCustomerSetup(runtime, opA.session, body, randomUUID()))).toBe("BM409");
    expect((await inspector.query("SELECT id FROM bm.customer_setups WHERE id=ANY($1::uuid[])", [[a.id, b.id]])).rowCount).toBe(2);
  });

  it("does not merge operators and never lists another operator's records", async () => {
    const mine = await startRecoverableCustomerSetup(runtime, opA.session, historicalInput, randomUUID());
    const other = await startRecoverableCustomerSetup(runtime, opB.session, historicalInput, randomUUID());
    expect(other.setup.id).not.toBe(mine.setup.id);
    expect((await readOperatorCustomerSetupRecovery(runtime, opB.session)).items.map(x => x.setup.id)).toEqual([other.setup.id]);
    expect((await readOperatorCustomerSetupRecovery(runtime, opA.session)).items.some(x => x.setup.id === other.setup.id)).toBe(false);
  });

  it("requires verified current passkey operator authority and forbids support/expired/revoked contexts", async () => {
    expect(await refused(readOperatorCustomerSetupRecovery(runtime, stranger.session))).toBe("BM404");
    expect(await refused(readOperatorCustomerSetupRecovery(runtime, await session(opA.user, "email_otp")))).toBe("BM404");
    expect(await refused(readOperatorCustomerSetupRecovery(runtime, await session(opA.user, "passkey", "-1 second")))).toBe("BM404");
    const supportSession = await session(opA.user);
    await inspector.query("UPDATE bm_auth.sessions SET selected_support_grant_id=$2 WHERE id=$1", [supportSession, randomUUID()]);
    expect(await refused(readOperatorCustomerSetupRecovery(runtime, supportSession))).toBe("BM404");
    await inspector.query("UPDATE bm_auth.platform_administrators SET status='suspended' WHERE user_id=$1", [opB.user]);
    expect(await refused(readOperatorCustomerSetupRecovery(runtime, opB.session))).toBe("BM404");
    await inspector.query("UPDATE bm_auth.platform_administrators SET status='active' WHERE user_id=$1", [opB.user]);
  });

  it("returns exact owner review only to the verified addressed owner; keys/hashes remain operator-only", async () => {
    const owner = historical.owner_user_id, unverifiedSession = await session(owner, "email_otp");
    await allow([owner]);
    expect(await refused(readOwnCustomerSetupReview(runtime, unverifiedSession, historical.id))).toBe("BM401");
    // Fixture verification only; the separate browser suite must exercise the actual captured OTP ceremony.
    await inspector.query("UPDATE bm_auth.users SET email_verified=true WHERE id=$1", [owner]);
    const review = await readOwnCustomerSetupReview(runtime, unverifiedSession, historical.id);
    expect(Object.keys(review).sort()).toEqual(["intent", "setup"]);
    expect(review.intent).toEqual({ ...historicalInput, business_day_cutoff: "04:30:00", pnc_window_cutoff: "22:15:00" });
    expect(await refused(readOwnCustomerSetupReview(runtime, stranger.session, historical.id))).toBe("BM404");
    await acceptCustomerSetup(runtime, unverifiedSession, historical.id);
    const completed = await provisionCustomerSetup(runtime, opA.session, historical.id);
    expect(completed.state).toBe("provisioned");
    expect((await inspector.query("SELECT business_day_cutoff::text business,pnc_window_cutoff::text pnc FROM bm.locations WHERE id=$1", [completed.location_id])).rows).toEqual([{ business: "04:30:00", pnc: "22:15:00" }]);
  });

  it("keeps aliases immutable and prevents old APIs from reusing them even after the new gate is killed", async () => {
    const alias = randomUUID(), original = await startRecoverableCustomerSetup(runtime, opA.session, historicalInput, alias);
    await inspector.query("UPDATE bm.customer_onboarding_recovery_control SET enabled=false WHERE singleton");
    for (const body of [historicalInput, input("must-not-leave-owner")]) {
      expect(await refused(startCustomerSetup(runtime, opA.session, body, alias))).toBe("BM409");
      if (body.owner_email !== historicalInput.owner_email) expect((await inspector.query("SELECT id FROM bm_auth.users WHERE email=$1", [body.owner_email])).rows).toEqual([]);
    }
    expect((await startCustomerSetup(runtime, opA.session, historicalInput, historicalKey)).id).toBe(original.setup.id);
    expect(await refused(inspector.query("UPDATE bm.customer_setup_recovery_receipts SET request_key='rewritten' WHERE operator_user_id=$1 AND request_key=$2", [opA.user, alias]))).toBe("55000");
    expect(await refused(inspector.query("TRUNCATE bm.customer_setup_recovery_receipts"))).toBe("55000");
    await inspector.query("UPDATE bm.customer_onboarding_recovery_control SET enabled=true WHERE singleton");
  });

  it("an in-flight new alias reservation fences a concurrent old start without orphan owner/setup effects", async () => {
    const alias = randomUUID(), changed = input("concurrent-old-orphan");
    const holder = await runtime.connect();
    try {
      await holder.query("BEGIN; SET LOCAL ROLE bm_app");
      await holder.query("SELECT bm.customer_setup_start_recoverable($1,$2::jsonb,$3)", [opA.session, JSON.stringify(historicalInput), alias]);
      const contender = refused(startCustomerSetup(runtime, opA.session, changed, alias));
      await waitForBlocked(); await holder.query("COMMIT");
      expect(await contender).toBe("BM409");
      expect((await inspector.query("SELECT id FROM bm_auth.users WHERE email=$1", [changed.owner_email])).rows).toEqual([]);
      expect((await inspector.query("SELECT id FROM bm.customer_setups WHERE operator_user_id=$1 AND command_key=$2", [opA.user, alias])).rows).toEqual([]);
    } finally { await holder.query("ROLLBACK"); holder.release(); }
  });

  it("a kill committed during the configuration wait refuses the whole new operation", async () => {
    const holder = await inspector.connect(), body = input("killed-before-create");
    try {
      await holder.query("BEGIN"); await holder.query("UPDATE bm.customer_onboarding_recovery_control SET enabled=false WHERE singleton");
      const waiting = refused(startRecoverableCustomerSetup(runtime, opA.session, body, randomUUID()));
      await waitForBlocked(); await holder.query("COMMIT"); expect(await waiting).toBe("BM404");
      expect((await inspector.query("SELECT id FROM bm_auth.users WHERE email=$1", [body.owner_email])).rows).toEqual([]);
    } finally { await holder.query("ROLLBACK"); holder.release(); }
    await inspector.query("UPDATE bm.customer_onboarding_recovery_control SET enabled=true WHERE singleton");
  });

  it("clock expiry during an idempotency-key wait is rechecked before writes", async () => {
    const expiring = await session(opA.user, "passkey", "700 milliseconds"), key = randomUUID(), body = input("expired-during-wait");
    const holder = await inspector.connect();
    try {
      await holder.query("BEGIN"); await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1,24601))", [`${opA.user}:${key}`]);
      const waiting = refused(startRecoverableCustomerSetup(runtime, expiring, body, key));
      await waitForBlocked(); await new Promise(r => setTimeout(r, 900)); await holder.query("COMMIT");
      expect(await waiting).toBe("BM404");
      expect((await inspector.query("SELECT id FROM bm_auth.users WHERE email=$1", [body.owner_email])).rows).toEqual([]);
    } finally { await holder.query("ROLLBACK"); holder.release(); }
  });

  it("owner review rechecks session expiry after a setup lock wait", async () => {
    const sid = await session(historical.owner_user_id, "email_otp", "700 milliseconds"), holder = await inspector.connect();
    try {
      await holder.query("BEGIN"); await holder.query("SELECT id FROM bm.customer_setups WHERE id=$1 FOR UPDATE", [historical.id]);
      const waiting = refused(readOwnCustomerSetupReview(runtime, sid, historical.id));
      await waitForBlocked(); await new Promise(r => setTimeout(r, 900)); await holder.query("COMMIT");
      expect(await waiting).toBe("BM401");
    } finally { await holder.query("ROLLBACK"); holder.release(); }
  });

  it("pages at most50 stable actor-owned canonical setups, independent of aliases and later inserts", async () => {
    const paging = await identity("paging", true); await allow([paging.user]);
    const source = { ...historicalInput, owner_email: `paging-owner-${suffix}@example.test` };
    const owner = await provisionIdentity(runtime, { email: source.owner_email, name: "Synthetic paging owner", emailVerified: false });
    for (let i = 0; i < 53; i++) {
      await inspector.query(`WITH normalized AS(SELECT bm.customer_setup_recovery_normalize($2::jsonb) value)
        INSERT INTO bm.customer_setups(operator_user_id,command_key,intent,intent_sha256,owner_user_id,expires_at,created_at)
        SELECT $1,$3,value,encode(sha256(convert_to(value::text,'UTF8')),'hex'),$4,clock_timestamp()+interval '7 days',clock_timestamp()-interval '2 hours' FROM normalized`,
      [paging.user, JSON.stringify({ ...source, business_name: `Synthetic paging ${i}` }), `paging-${i}-${suffix}`, owner]);
    }
    const first = await readOperatorCustomerSetupRecovery(runtime, paging.session);
    expect(first.items).toHaveLength(50); expect(first.next_cursor).not.toBeNull();
    const later = await startRecoverableCustomerSetup(runtime, paging.session, input("later-page-insert"), randomUUID());
    const second = await readOperatorCustomerSetupRecovery(runtime, paging.session, first.next_cursor ?? undefined);
    expect(second.items).toHaveLength(3); expect(second.next_cursor).toBeNull();
    const ids = [...first.items, ...second.items].map(r => r.setup.id); expect(new Set(ids).size).toBe(53); expect(ids).not.toContain(later.setup.id);
    expect(await refused(readOperatorCustomerSetupRecovery(runtime, paging.session, { created_at: "infinity", id: randomUUID() }))).toBe("BM422");
  });
});
