import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { applyDemoEnvironment, assertDemoBoundary, demoCredentialSheet, demoDatabaseName,
  demoCanonicalIdentities, demoCanonicalIdentityVersion, demoEvidenceRoot, demoInfrastructureRoot,
  demoMigrationChecksum, demoStateRoot, defaultDemoPorts } from "./demo-boundary.mjs";
import { ensureDemoInfrastructure, verifyDemoInfrastructure } from "./demo-infrastructure.mjs";
import { pnpmCommand } from "./pnpm-command.mjs";
import { root } from "./environment.mjs";

const callerEnvironment = { ...process.env };
applyDemoEnvironment(process.env);
const { databasePort } = await assertDemoBoundary();
if (databasePort !== defaultDemoPorts.database) throw new Error("Unexpected Owner Demo database port.");
const pnpm = pnpmCommand();
const require = createRequire(new URL("../packages/database/package.json", import.meta.url));
const pg = require("pg");

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit", windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`Owner Demo command failed (${result.status ?? "spawn error"}).`);
}

await ensureDemoInfrastructure();
await verifyDemoInfrastructure();
const fixtureDatabaseName = `${demoDatabaseName}_canonical_fixture`;
const fixtureStateRoot = resolve(demoInfrastructureRoot, "canonical-state");
const fixtureMetadataPath = resolve(demoInfrastructureRoot, "canonical-fixture.json");
let usedCanonicalFixture = false;
const admin = new pg.Pool({
  connectionString: `postgresql://bm_local_admin:bm_local_admin@127.0.0.1:${databasePort}/postgres`,
  max: 1, connectionTimeoutMillis: 2000
});
try {
  await admin.query(`DO $demo$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='bm_demo') THEN
      CREATE ROLE bm_demo LOGIN PASSWORD 'bm_demo' CREATEDB CREATEROLE INHERIT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='bm_demo_runtime') THEN
      CREATE ROLE bm_demo_runtime LOGIN PASSWORD 'bm_demo_runtime' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='bm_demo_worker_runtime') THEN
      CREATE ROLE bm_demo_worker_runtime LOGIN PASSWORD 'bm_demo_worker_runtime' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
    END IF;
  END $demo$`);
  await admin.query("ALTER ROLE bm_demo INHERIT");
  await admin.query("GRANT bm_app TO bm_demo_runtime");
  await admin.query("GRANT bm_worker TO bm_demo_worker_runtime");
  await admin.query("GRANT bm_queue_executor TO bm_demo");
  const existing = await admin.query("SELECT datname, datdba::regrole::text AS owner FROM pg_database WHERE datname=$1", [demoDatabaseName]);
  if (existing.rows[0] !== undefined && existing.rows[0].owner !== "bm_demo") {
    throw new Error("Existing demo database has an unexpected owner; reset refused.");
  }
  const fixture = await admin.query("SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname=$1", [fixtureDatabaseName]);
  const fixtureArtifactsExist = existsSync(fixtureStateRoot) && existsSync(fixtureMetadataPath);
  if ((fixture.rowCount === 1) !== fixtureArtifactsExist) {
    throw new Error("Canonical Owner Demo fixture database/files are incomplete; reset refused without changing the current demo.");
  }
  if (fixture.rowCount === 1) {
    if (fixture.rows[0]?.owner !== "bm_demo") throw new Error("Canonical Owner Demo fixture has an unexpected owner.");
    const metadata = JSON.parse(await readFile(fixtureMetadataPath, "utf8"));
    if (metadata.migrationChecksum !== demoMigrationChecksum) {
      throw new Error("Canonical Owner Demo fixture does not match the reviewed migration checksum.");
    }
    if (metadata.version === 3 && metadata.canonicalIdentityVersion === demoCanonicalIdentityVersion) {
      usedCanonicalFixture = true;
    } else if (metadata.version === 1 || metadata.version === 2) {
      await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()",
        [fixtureDatabaseName]);
      await admin.query(`DROP DATABASE ${fixtureDatabaseName}`);
      await rm(fixtureStateRoot, { recursive: true, force: true });
      await rm(fixtureMetadataPath, { force: true });
      await rm(demoCanonicalIdentities, { force: true });
    } else {
      throw new Error("Canonical Owner Demo fixture metadata version is unsupported.");
    }
  }
  await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IN ($1,$2) AND pid<>pg_backend_pid()",
    [demoDatabaseName, `${demoDatabaseName}_previous`]);
  await admin.query(`DROP DATABASE IF EXISTS ${demoDatabaseName}_previous`);
  if (existing.rows[0] !== undefined) await admin.query(`ALTER DATABASE ${demoDatabaseName} RENAME TO ${demoDatabaseName}_previous`);
  await admin.query(usedCanonicalFixture
    ? `CREATE DATABASE ${demoDatabaseName} WITH TEMPLATE ${fixtureDatabaseName} OWNER bm_demo`
    : `CREATE DATABASE ${demoDatabaseName} OWNER bm_demo`);
} finally {
  await admin.end();
}

const stateBackup = `${demoStateRoot}.previous`;
if (existsSync(stateBackup)) await rm(stateBackup, { recursive: true, force: true });
if (existsSync(demoStateRoot)) await rename(demoStateRoot, stateBackup);
const sheet = `# Owner Demo accounts

All identities are fictional. There are no passwords. On the sign-in page, request a fresh one-time code, then open the loopback-only Demo OTP inbox printed by this command. Codes expire after five minutes and cannot be reused.

| Display name | Email | Role / authority | Expected landing | Authorized scope | Demonstrate |
|---|---|---|---|---|---|
| Olivia Harbor | owner@harbor-demo.invalid | Primary Owner | Home | Harbor Lantern Retail LLC; both locations | Full owner workflow, people, schedules, operations, support approvals |
| Priya Lantern | partner@harbor-demo.invalid | Partner | Home | Harbor Lantern Retail LLC; both locations | Explicitly delegated operations and schedules; primary-owner protection |
| Marcus Reed | manager@harbor-demo.invalid | Manager | Home | Maple Harbor Fuel | Location-scoped scheduling and operations |
| Elena Park | employee@harbor-demo.invalid | Employee | Home | Maple Harbor Fuel only | Current coverage, My Schedule, restricted Payroll |
| Wendy Welcome | welcome@harbor-demo.invalid | Pending assignment | Pending assignment | No business data | Safe unassigned state |
| Avery Admin | admin-none@platform-demo.invalid | Platform Administrator, no grant | Pending assignment | None | No business access without approval |
| Riley Read | admin-read@platform-demo.invalid | Platform Administrator, READ ONLY | Support chooser | Maple Harbor Fuel | Bounded read-only Operations and Evidence |
| Finley Full | admin-full@platform-demo.invalid | Platform Administrator, FULL | Support chooser | Maple Harbor Fuel | Bounded mutable Operations and Evidence |
| June Juniper | owner@juniper-demo.invalid | Primary Owner | Home | Juniper Table Group LLC; Juniper Kitchen | Cross-tenant nondisclosure |

No active OTP, session token, cookie, passkey, or reusable privileged credential is written to this file.
`;
try {
  run(pnpm.command, [...pnpm.args, "--filter", "@bm/domain", "build"]);
  run(pnpm.command, [...pnpm.args, "--filter", "@bm/database", "build"]);
  if (usedCanonicalFixture) {
    await cp(fixtureStateRoot, demoStateRoot, { recursive: true, force: false, errorOnExist: true });
  } else {
    await mkdir(demoEvidenceRoot, { recursive: true });
    run(pnpm.command, [...pnpm.args, "--filter", "@bm/database", "migrate"]);
    run(process.execPath, [resolve(root, "scripts/seed-owner-demo.mjs")]);
    await writeFile(demoCredentialSheet, sheet, { encoding: "utf8", mode: 0o600 });
  }
  run(process.execPath, [resolve(root, "scripts/verify-owner-demo.mjs")]);
  const cleanup = new pg.Client({ connectionString: `postgresql://bm_local_admin:bm_local_admin@127.0.0.1:${databasePort}/postgres` });
  await cleanup.connect();
  try {
    if (!usedCanonicalFixture) {
      await cleanup.query(`CREATE DATABASE ${fixtureDatabaseName} WITH TEMPLATE ${demoDatabaseName} OWNER bm_demo`);
      await rm(fixtureStateRoot, { recursive: true, force: true });
      await cp(demoStateRoot, fixtureStateRoot, { recursive: true, force: false, errorOnExist: true });
      await writeFile(fixtureMetadataPath, `${JSON.stringify({ version: 3,
        canonicalIdentityVersion: demoCanonicalIdentityVersion, migrationChecksum: demoMigrationChecksum,
        createdAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
    }
    await cleanup.query(`DROP DATABASE IF EXISTS ${demoDatabaseName}_previous`);
  }
  finally { await cleanup.end(); }
  await rm(stateBackup, { recursive: true, force: true });
} catch (error) {
  const rollback = new pg.Client({ connectionString: `postgresql://bm_local_admin:bm_local_admin@127.0.0.1:${databasePort}/postgres` });
  await rollback.connect();
  try {
    await rollback.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()", [demoDatabaseName]);
    await rollback.query(`DROP DATABASE IF EXISTS ${demoDatabaseName}`);
    if (!usedCanonicalFixture) await rollback.query(`DROP DATABASE IF EXISTS ${fixtureDatabaseName}`);
    const previous = await rollback.query("SELECT 1 FROM pg_database WHERE datname=$1", [`${demoDatabaseName}_previous`]);
    if (previous.rowCount === 1) await rollback.query(`ALTER DATABASE ${demoDatabaseName}_previous RENAME TO ${demoDatabaseName}`);
  } finally { await rollback.end(); }
  await rm(demoStateRoot, { recursive: true, force: true });
  if (!usedCanonicalFixture) {
    await rm(fixtureStateRoot, { recursive: true, force: true });
    await rm(fixtureMetadataPath, { force: true });
    await rm(demoCanonicalIdentities, { force: true });
  }
  if (existsSync(stateBackup)) await rename(stateBackup, demoStateRoot);
  Object.assign(process.env, callerEnvironment);
  throw error;
}

console.log("Owner Demo reset complete.");
console.log(`Web: ${process.env.BETTER_AUTH_URL}`);
console.log(`Web readiness: ${process.env.BETTER_AUTH_URL}/api/ready`);
console.log(`Worker readiness: http://127.0.0.1:${process.env.WORKER_PORT}/ready`);
console.log(`OTP inbox: ${process.env.BETTER_AUTH_URL}/demo/inbox`);
console.log(`Credential sheet: ${demoCredentialSheet}`);
console.log(`Runbook: ${resolve(root, "docs/runbooks/owner-demo.md")}`);
