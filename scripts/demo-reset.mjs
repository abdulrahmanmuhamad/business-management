import { createRequire } from "node:module";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { applyDemoEnvironment, assertDemoBoundary, demoCredentialSheet, demoDatabaseName,
  demoEvidenceRoot, demoInfrastructureMarker, demoRoot } from "./demo-boundary.mjs";
import { pnpmCommand } from "./pnpm-command.mjs";
import { root } from "./environment.mjs";

applyDemoEnvironment();
const { databasePort } = await assertDemoBoundary();
const pnpm = pnpmCommand();
const require = createRequire(new URL("../packages/database/package.json", import.meta.url));
const pg = require("pg");

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit", windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`Owner Demo command failed (${result.status ?? "spawn error"}).`);
}

// Reuse a healthy repository-local PostgreSQL service when one is already on
// the configured loopback port. Otherwise start this worktree's reviewed
// native/Docker fallback. Demo data still lives only in bm_owner_demo.
const probe = new pg.Client({
  connectionString: `postgresql://bm_local_admin:bm_local_admin@127.0.0.1:${databasePort}/postgres`,
  connectionTimeoutMillis: 1000
});
let infrastructureReady = false;
let infrastructureStarted = false;
try {
  await probe.connect();
  await probe.query("SELECT 1");
  infrastructureReady = true;
} catch {
  infrastructureReady = false;
} finally {
  await probe.end().catch(() => undefined);
}
if (!infrastructureReady) {
  const infraEnv = { ...process.env, BM_DEMO_MODE: undefined,
    MIGRATION_DATABASE_URL: `postgresql://bm_dev:bm_dev@127.0.0.1:${databasePort}/bm_dev`,
    DATABASE_URL: `postgresql://bm_runtime:bm_runtime@127.0.0.1:${databasePort}/bm_dev`,
    WORKER_DATABASE_URL: `postgresql://bm_worker_runtime:bm_worker_runtime@127.0.0.1:${databasePort}/bm_dev` };
  run(process.execPath, [resolve(root, "scripts/dev-infra.mjs")], infraEnv);
  infrastructureStarted = true;
}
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
  await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()", [demoDatabaseName]);
  await admin.query(`DROP DATABASE IF EXISTS ${demoDatabaseName}`);
  await admin.query(`CREATE DATABASE ${demoDatabaseName} OWNER bm_demo`);
} finally {
  await admin.end();
}

await rm(demoRoot, { recursive: true, force: true });
await mkdir(demoEvidenceRoot, { recursive: true });
if (infrastructureStarted) await writeFile(demoInfrastructureMarker, "started-by-owner-demo\n", { encoding: "utf8" });
run(pnpm.command, [...pnpm.args, "--filter", "@bm/domain", "build"]);
run(pnpm.command, [...pnpm.args, "--filter", "@bm/database", "build"]);
run(pnpm.command, [...pnpm.args, "--filter", "@bm/database", "migrate"]);
run(process.execPath, [resolve(root, "scripts/seed-owner-demo.mjs")]);

const sheet = `# Owner Demo accounts

All identities are fictional. There are no passwords. On the sign-in page, request a fresh one-time code, then open the loopback-only [Demo OTP inbox](http://localhost:3200/demo/inbox). Codes expire after five minutes and cannot be reused.

| Display name | Email | Role / authority | Expected landing | Authorized scope | Demonstrate |
|---|---|---|---|---|---|
| Olivia Harbor | owner@harbor-demo.invalid | Primary Owner | Home | Harbor Lantern Retail LLC; both locations | Full owner workflow, people, schedules, operations, support approvals |
| Priya Lantern | partner@harbor-demo.invalid | Partner | Home | Harbor Lantern Retail LLC; both locations | Delegated authority and primary-owner protection |
| Marcus Reed | manager@harbor-demo.invalid | Manager | Home | Maple Harbor Fuel | Location-scoped scheduling and operations |
| Elena Park | employee@harbor-demo.invalid | Employee | Home | Maple Harbor Fuel only | Current coverage, My Schedule, restricted Payroll |
| Wendy Welcome | welcome@harbor-demo.invalid | Pending assignment | Pending assignment | No business data | Safe unassigned state |
| Avery Admin | admin-none@platform-demo.invalid | Platform Administrator, no grant | Pending assignment | None | No business access without approval |
| Riley Read | admin-read@platform-demo.invalid | Platform Administrator, READ ONLY | Support chooser | Maple Harbor Fuel | Bounded read-only support and attributed banner |
| Finley Full | admin-full@platform-demo.invalid | Platform Administrator, FULL | Support chooser | Maple Harbor Fuel | Bounded mutable support and attributed banner |
| June Juniper | owner@juniper-demo.invalid | Primary Owner | Home | Juniper Table Group LLC; Juniper Kitchen | Cross-tenant nondisclosure |

No active OTP, session token, cookie, passkey, or reusable privileged credential is written to this file.
`;
await writeFile(demoCredentialSheet, sheet, { encoding: "utf8", mode: 0o600 });

console.log("Owner Demo reset complete.");
console.log("Web: http://localhost:3200");
console.log("Web readiness: http://localhost:3200/api/ready");
console.log("Worker readiness: http://127.0.0.1:3201/ready");
console.log("OTP inbox: http://localhost:3200/demo/inbox");
console.log(`Credential sheet: ${demoCredentialSheet}`);
console.log(`Runbook: ${resolve(root, "docs/runbooks/owner-demo.md")}`);
