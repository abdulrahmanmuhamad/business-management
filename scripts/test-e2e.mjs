import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createDatabasePool, withTenantTransaction } from "../packages/database/dist/index.js";

const root = resolve(import.meta.dirname, "..");
const envFile = resolve(root, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
if (process.env.TEST_DATABASE_URL === undefined) throw new Error("TEST_DATABASE_URL is required for e2e readiness.");
const testUrl = new URL(process.env.TEST_DATABASE_URL);
if (!["127.0.0.1", "localhost", "[::1]"].includes(testUrl.hostname) || !testUrl.pathname.endsWith("_test")) {
  throw new Error("E2E requires a loopback *_test database.");
}
const tenantId = randomUUID();
const pool = createDatabasePool(testUrl.toString());
try {
  await withTenantTransaction(pool, tenantId, (client) => client.query(
    "INSERT INTO bm.tenants (id, name) VALUES ($1, 'Synthetic browser worker tenant')", [tenantId]
  ));
} finally { await pool.end(); }

const environment = {
  ...process.env, DATABASE_URL: testUrl.toString(), WORKER_ENABLED: "true", WORKER_TENANT_ID: tenantId
};
const web = spawn(
  process.execPath,
  [resolve(root, "apps/web/node_modules/next/dist/bin/next"), "start", "--port", "3100"],
  { cwd: resolve(root, "apps/web"), env: environment, stdio: "inherit" }
);
const worker = spawn(process.execPath, [resolve(root, "apps/worker/dist/server.js")], {
  cwd: resolve(root, "apps/worker"),
  env: { ...environment, WORKER_PORT: "3101" },
  stdio: "inherit"
});
const disabledWorker = spawn(process.execPath, [resolve(root, "apps/worker/dist/server.js")], {
  cwd: resolve(root, "apps/worker"),
  env: { ...environment, WORKER_PORT: "3102", WORKER_ENABLED: "false" },
  stdio: "inherit"
});

async function waitFor(url) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // The child is still starting.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function waitForExit(child) {
  return new Promise((resolveExit) => child.once("exit", (code) => resolveExit(code ?? 1)));
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    waitForExit(child),
    new Promise((resolveDelay) => setTimeout(resolveDelay, 5_000))
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

try {
  await Promise.all([
    waitFor("http://127.0.0.1:3100/api/ready"),
    waitFor("http://127.0.0.1:3101/ready"),
    waitFor("http://127.0.0.1:3102/health")
  ]);
  const playwright = spawn(
    process.execPath,
    [resolve(root, "node_modules/@playwright/test/cli.js"), "test"],
    { cwd: root, env: environment, stdio: "inherit" }
  );
  process.exitCode = await waitForExit(playwright);
} finally {
  await Promise.all([stop(web), stop(worker), stop(disabledWorker)]);
}
