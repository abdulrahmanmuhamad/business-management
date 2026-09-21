import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { cp, mkdir, rm } from "node:fs/promises";
import net from "node:net";
import { resolve } from "node:path";
import { loadEnvironment, requireTestReset, root } from "./environment.mjs";
import { governedDemoTestToken } from "./demo-boundary.mjs";

loadEnvironment();
requireTestReset(process.env);
const testMigration = process.env.TEST_MIGRATION_DATABASE_URL;
const testRuntime = process.env.TEST_DATABASE_URL;
const testWorker = process.env.TEST_WORKER_DATABASE_URL;
const applicationMigration = process.env.MIGRATION_DATABASE_URL;
const applicationRuntime = process.env.DATABASE_URL;
const applicationWorker = process.env.WORKER_DATABASE_URL;
if (!testMigration || !testRuntime || !testWorker || !applicationMigration || !applicationRuntime || !applicationWorker) {
  throw new Error("Governed Owner Demo tests require separate application and TEST_* database URLs.");
}
const testAddress = new URL(testMigration);
if (!["127.0.0.1", "localhost", "::1"].includes(testAddress.hostname) || !testAddress.pathname.endsWith("_test")) {
  throw new Error("Governed Owner Demo tests require a loopback *_test database.");
}
const testRoot = resolve(root, ".local", "owner-demo-test");
const evidenceRoot = resolve(testRoot, "state", "private-evidence");
const manifestPath = resolve(testRoot, "state", "demo-manifest.json");
const generation = randomUUID();
const environment = {
  ...process.env,
  BM_ENV: process.env.CI === "true" ? "ci" : "test",
  BM_GOVERNED_DEMO_TEST: governedDemoTestToken,
  MIGRATION_DATABASE_URL: testMigration,
  DATABASE_URL: testRuntime,
  WORKER_DATABASE_URL: testWorker,
  WEB_PORT: "3210",
  WORKER_PORT: "3211",
  WORKER_ENABLED: "true",
  PRIVATE_OBJECT_STORAGE_ROOT: evidenceRoot,
  BM_OWNER_DEMO_MANIFEST: manifestPath,
  BETTER_AUTH_URL: "http://localhost:3210",
  AUTH_RP_ID: "localhost",
  AUTH_RP_ORIGIN: "http://localhost:3210",
  AUTH_MAIL_MODE: "capture",
  BM_DEMO_GENERATION_TOKEN: generation
};
delete environment.BM_DEMO_MODE;

function run(command, args, env = environment) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit", windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`Governed Owner Demo test setup failed (${result.status ?? "spawn error"}).`);
}

async function portFree(port) {
  const occupied = await new Promise((resolveCheck) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(400);
    socket.once("connect", () => { socket.destroy(); resolveCheck(true); });
    socket.once("timeout", () => { socket.destroy(); resolveCheck(false); });
    socket.once("error", () => resolveCheck(false));
  });
  if (occupied) throw new Error(`Governed Owner Demo test port ${port} is occupied.`);
}

const workerCount = 4;
const workerPorts = Array.from({ length: workerCount }, (_value, index) => [3220 + index * 2, 3221 + index * 2]).flat();
await Promise.all(workerPorts.map((value) => portFree(value)));
await rm(testRoot, { recursive: true, force: true });
await mkdir(evidenceRoot, { recursive: true });
run(process.execPath, [resolve(root, "scripts", "reset-test.mjs")], { ...environment,
  MIGRATION_DATABASE_URL: applicationMigration, DATABASE_URL: applicationRuntime, WORKER_DATABASE_URL: applicationWorker });
run(process.execPath, [resolve(root, "scripts", "seed-owner-demo.mjs")]);
run(process.execPath, [resolve(root, "scripts", "verify-owner-demo.mjs")]);
const canonicalStateRoot = resolve(testRoot, "canonical-state");
await cp(resolve(testRoot, "state"), canonicalStateRoot, { recursive: true });

const require = createRequire(new URL("../packages/database/package.json", import.meta.url));
const { Client } = require("pg");
const databaseName = testAddress.pathname.slice(1);
const fixtureName = `${databaseName}_owner_demo_fixture`;
const quoted = (value) => `"${String(value).replaceAll('"', '""')}"`;
async function dropDatabase(client, name) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await client.query(`DROP DATABASE IF EXISTS ${quoted(name)}`);
      return;
    } catch (error) {
      if (error?.code !== "55006") throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    }
  }
  throw new Error(`Governed Owner Demo database ${name} remained connected.`);
}
const adminAddress = new URL(testMigration);
adminAddress.pathname = "/postgres";
const admin = new Client({ connectionString: adminAddress.toString() });
await admin.connect();
try {
  await dropDatabase(admin, fixtureName);
  await admin.query(`CREATE DATABASE ${fixtureName} WITH TEMPLATE ${databaseName} OWNER bm_test`);
  await dropDatabase(admin, databaseName);
  await admin.query(`CREATE DATABASE ${databaseName} WITH TEMPLATE ${fixtureName} OWNER bm_test`);
} finally { await admin.end(); }
run(process.execPath, [resolve(root, "scripts", "verify-owner-demo.mjs")]);

function databaseUrl(source, name) {
  const value = new URL(source);
  value.pathname = `/${name}`;
  return value.toString();
}
const stacks = [];
const provision = new Client({ connectionString: adminAddress.toString() });
await provision.connect();
for (let index = 0; index < workerCount; index += 1) {
  const database = `${databaseName}_owner_demo_${index}_test`;
  await dropDatabase(provision, database);
  await provision.query(`CREATE DATABASE ${database} WITH TEMPLATE ${fixtureName} OWNER bm_test`);
  const workerRoot = resolve(testRoot, "workers", String(index));
  await rm(workerRoot, { recursive: true, force: true });
  await cp(canonicalStateRoot, resolve(workerRoot, "state"), { recursive: true });
  const webPort = 3220 + index * 2;
  const workerPort = webPort + 1;
  const stackEnvironment = {
    ...environment,
    BM_OWNER_DEMO_WORKER_INDEX: String(index),
    MIGRATION_DATABASE_URL: databaseUrl(testMigration, database),
    DATABASE_URL: databaseUrl(testRuntime, database),
    WORKER_DATABASE_URL: databaseUrl(testWorker, database),
    WEB_PORT: String(webPort), WORKER_PORT: String(workerPort),
    BETTER_AUTH_URL: `http://localhost:${webPort}`,
    AUTH_RP_ORIGIN: `http://localhost:${webPort}`,
    PRIVATE_OBJECT_STORAGE_ROOT: resolve(workerRoot, "state", "private-evidence"),
    BM_OWNER_DEMO_MANIFEST: resolve(workerRoot, "state", "demo-manifest.json")
  };
  const snapshot = new Client({ connectionString: stackEnvironment.MIGRATION_DATABASE_URL });
  await snapshot.connect();
  try {
    await snapshot.query("DROP SCHEMA IF EXISTS owner_demo_fixture CASCADE");
    await snapshot.query("CREATE SCHEMA owner_demo_fixture");
    const forced = await snapshot.query(`SELECT ns.nspname AS schema_name,rel.relname AS table_name FROM pg_class rel
      JOIN pg_namespace ns ON ns.oid=rel.relnamespace WHERE rel.relforcerowsecurity AND ns.nspname IN ('bm','bm_auth')`);
    for (const row of forced.rows) await snapshot.query(`ALTER TABLE ${quoted(row.schema_name)}.${quoted(row.table_name)} NO FORCE ROW LEVEL SECURITY`);
    const tables = await snapshot.query(`SELECT schemaname AS schema_name,tablename AS table_name FROM pg_tables
      WHERE schemaname IN ('bm','bm_auth') ORDER BY 1,2`);
    for (const row of tables.rows) {
      await snapshot.query(`CREATE TABLE owner_demo_fixture.${quoted(`${row.schema_name}__${row.table_name}`)} AS TABLE ${quoted(row.schema_name)}.${quoted(row.table_name)}`);
    }
    const constraints = await snapshot.query(`SELECT ns.nspname AS schema_name,rel.relname AS table_name,con.conname
      FROM pg_constraint con JOIN pg_class rel ON rel.oid=con.conrelid JOIN pg_namespace ns ON ns.oid=rel.relnamespace
      WHERE con.contype='f' AND NOT con.condeferrable AND ns.nspname IN ('bm','bm_auth') ORDER BY 1,2,3`);
    for (const row of constraints.rows) await snapshot.query(`ALTER TABLE ${quoted(row.schema_name)}.${quoted(row.table_name)} ALTER CONSTRAINT ${quoted(row.conname)} DEFERRABLE INITIALLY DEFERRED`);
  } finally { await snapshot.end(); }
  const web = spawn(process.execPath, [resolve(root, "apps", "web", "node_modules", "next", "dist", "bin", "next"),
    "start", "--hostname", "127.0.0.1", "--port", String(webPort)],
  { cwd: resolve(root, "apps", "web"), env: stackEnvironment, stdio: "inherit", windowsHide: true });
  const worker = spawn(process.execPath, [resolve(root, "apps", "worker", "dist", "server.js")],
    { cwd: resolve(root, "apps", "worker"), env: stackEnvironment, stdio: "inherit", windowsHide: true });
  stacks.push({ index, database, workerRoot, webPort, workerPort, environment: stackEnvironment, web, worker });
}
await provision.end();

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode ?? 1);
  return new Promise((resolveExit) => child.once("exit", (code) => resolveExit(code ?? 1)));
}
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([waitForExit(child), new Promise((resolveDelay) => setTimeout(resolveDelay, 5_000))]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([waitForExit(child), new Promise((_resolveDelay, rejectDelay) =>
      setTimeout(() => rejectDelay(new Error("Governed Owner Demo process did not stop.")), 5_000))]);
  }
}
async function ready(url, service, child) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`${service} exited before governed readiness.`);
    try {
      const response = await fetch(url);
      const body = await response.json();
      if (response.ok && body.service === service && response.headers.get("x-bm-demo-generation") === generation) return;
    } catch { /* bounded readiness retry */ }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }
  throw new Error(`Governed Owner Demo ${service} readiness timed out.`);
}

try {
  await Promise.all(stacks.flatMap((stack) => [
    ready(`http://127.0.0.1:${stack.webPort}/api/ready`, "web", stack.web),
    ready(`http://127.0.0.1:${stack.workerPort}/ready`, "worker", stack.worker)
  ]));
  await Promise.all(stacks.map((stack) => stop(stack.worker)));
  const playwrightEnvironment = { ...environment, BM_OWNER_DEMO_WORKERS: JSON.stringify(stacks.map((stack) => ({
    index: stack.index, baseURL: `http://localhost:${stack.webPort}`, database: stack.database,
    migrationDatabaseUrl: stack.environment.MIGRATION_DATABASE_URL, workerRoot: stack.workerRoot,
    canonicalStateRoot
  }))) };
  const playwright = spawn(process.execPath, [resolve(root, "node_modules", "@playwright", "test", "cli.js"),
    "test", "--config", "playwright.demo.config.ts", ...process.argv.slice(2).filter((arg) => arg !== "--")],
  { cwd: root, env: playwrightEnvironment, stdio: "inherit", windowsHide: true });
  process.exitCode = await waitForExit(playwright);
} finally {
  await Promise.all(stacks.flatMap((stack) => [stop(stack.web), stop(stack.worker)]));
  const cleanup = new Client({ connectionString: adminAddress.toString() });
  await cleanup.connect();
  try {
    for (const stack of stacks) await dropDatabase(cleanup, stack.database);
    await dropDatabase(cleanup, fixtureName);
  }
  finally { await cleanup.end(); }
}
