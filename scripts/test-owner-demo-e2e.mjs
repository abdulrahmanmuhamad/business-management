import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, rm } from "node:fs/promises";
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

await Promise.all([portFree(3210), portFree(3211)]);
await rm(testRoot, { recursive: true, force: true });
await mkdir(evidenceRoot, { recursive: true });
run(process.execPath, [resolve(root, "scripts", "reset-test.mjs")], { ...environment,
  MIGRATION_DATABASE_URL: applicationMigration, DATABASE_URL: applicationRuntime, WORKER_DATABASE_URL: applicationWorker });
run(process.execPath, [resolve(root, "scripts", "seed-owner-demo.mjs")]);
run(process.execPath, [resolve(root, "scripts", "verify-owner-demo.mjs")]);

const require = createRequire(new URL("../packages/database/package.json", import.meta.url));
const { Client } = require("pg");
const databaseName = testAddress.pathname.slice(1);
const fixtureName = `${databaseName}_owner_demo_fixture`;
const adminAddress = new URL(testMigration);
adminAddress.pathname = "/postgres";
const admin = new Client({ connectionString: adminAddress.toString() });
await admin.connect();
try {
  await admin.query(`DROP DATABASE IF EXISTS ${fixtureName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${fixtureName} WITH TEMPLATE ${databaseName} OWNER bm_test`);
  await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${databaseName} WITH TEMPLATE ${fixtureName} OWNER bm_test`);
} finally { await admin.end(); }
run(process.execPath, [resolve(root, "scripts", "verify-owner-demo.mjs")]);

const web = spawn(process.execPath, [resolve(root, "apps", "web", "node_modules", "next", "dist", "bin", "next"),
  "start", "--hostname", "127.0.0.1", "--port", "3210"],
{ cwd: resolve(root, "apps", "web"), env: environment, stdio: "inherit", windowsHide: true });
const worker = spawn(process.execPath, [resolve(root, "apps", "worker", "dist", "server.js")],
  { cwd: resolve(root, "apps", "worker"), env: environment, stdio: "inherit", windowsHide: true });

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode ?? 1);
  return new Promise((resolveExit) => child.once("exit", (code) => resolveExit(code ?? 1)));
}
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([waitForExit(child), new Promise((resolveDelay) => setTimeout(resolveDelay, 5_000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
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
  await Promise.all([ready("http://127.0.0.1:3210/api/ready", "web", web),
    ready("http://127.0.0.1:3211/ready", "worker", worker)]);
  const playwright = spawn(process.execPath, [resolve(root, "node_modules", "@playwright", "test", "cli.js"),
    "test", "--config", "playwright.demo.config.ts", ...process.argv.slice(2).filter((arg) => arg !== "--")],
  { cwd: root, env: environment, stdio: "inherit", windowsHide: true });
  process.exitCode = await waitForExit(playwright);
} finally {
  await Promise.all([stop(web), stop(worker)]);
  const cleanup = new Client({ connectionString: adminAddress.toString() });
  await cleanup.connect();
  try { await cleanup.query(`DROP DATABASE IF EXISTS ${fixtureName} WITH (FORCE)`); }
  finally { await cleanup.end(); }
}
