import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  createDatabasePool,
  createTenantFoundation,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  withTenantTransaction
} from "../packages/database/dist/index.js";
import { loadEnvironment, requireTestReset } from "./environment.mjs";

const root = resolve(import.meta.dirname, "..");
const privateObjectStorageRoot = await mkdtemp(join(tmpdir(), "bm008-e2e-private-"));
loadEnvironment();
requireTestReset(process.env);
if (process.env.TEST_DATABASE_URL === undefined) throw new Error("TEST_DATABASE_URL is required for e2e readiness.");
const testUrl = new URL(process.env.TEST_DATABASE_URL);
if (!["127.0.0.1", "localhost", "[::1]"].includes(testUrl.hostname) || !testUrl.pathname.endsWith("_test")) {
  throw new Error("E2E requires a loopback *_test database.");
}
const evidenceTenantId = "00000000-0000-4000-8000-000000000801";
const foreignEvidenceTenantId = "00000000-0000-4000-8000-000000000811";
const tenantId = randomUUID();
const pool = createDatabasePool(testUrl.toString());
try {
  await withTenantTransaction(pool, tenantId, (client) => client.query(
    "INSERT INTO bm.tenants (id, name) VALUES ($1, 'Synthetic browser worker tenant')", [tenantId]
  ));
  await provisionIdentity(pool, {
    id: "00000000-0000-4000-8000-000000000777",
    email: "e2e-user@example.invalid",
    name: "Synthetic browser user",
    emailVerified: true
  }).catch((error) => {
    if (error?.code !== "23505") throw error;
  });
  await provisionIdentity(pool, {
    id: "00000000-0000-4000-8000-000000000778",
    email: "e2e-user-b@example.invalid",
    name: "Synthetic browser user B",
    emailVerified: true
  }).catch((error) => {
    if (error?.code !== "23505") throw error;
  });
  await provisionIdentity(pool, {
    id: "00000000-0000-4000-8000-000000000779",
    email: "e2e-cross-tenant@example.invalid",
    name: "Synthetic cross-tenant browser owner",
    emailVerified: true
  }).catch((error) => {
    if (error?.code !== "23505") throw error;
  });
  await pool.query(
    `DELETE FROM bm_auth.sessions WHERE user_id IN ($1, $2, $3)`,
    ["00000000-0000-4000-8000-000000000777", "00000000-0000-4000-8000-000000000778",
      "00000000-0000-4000-8000-000000000779"]
  );
  await pool.query(
    `DELETE FROM bm_auth.passkeys WHERE user_id IN ($1, $2, $3)`,
    ["00000000-0000-4000-8000-000000000777", "00000000-0000-4000-8000-000000000778",
      "00000000-0000-4000-8000-000000000779"]
  );
  await pool.query("DELETE FROM bm_auth.rate_limits");
  await createTenantFoundation(pool, {
    tenantId: evidenceTenantId,
    tenantName: "Synthetic BM-008 browser tenant",
    legalEntityId: "00000000-0000-4000-8000-000000000802",
    legalEntityName: "Synthetic BM-008 browser entity",
    locationId: "00000000-0000-4000-8000-000000000803",
    locationName: "Synthetic BM-008 browser location",
    locationType: "gas_station",
    timezone: "America/New_York",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  }).catch((error) => {
    if (error?.code !== "23505") throw error;
  });
  await provisionTenantPrimaryOwner(
    pool,
    evidenceTenantId,
    "00000000-0000-4000-8000-000000000778"
  ).catch((error) => {
    if (error?.code !== "23505") throw error;
  });
  await createTenantFoundation(pool, {
    tenantId: foreignEvidenceTenantId,
    tenantName: "Synthetic BM-008 cross-tenant browser tenant",
    legalEntityId: "00000000-0000-4000-8000-000000000812",
    legalEntityName: "Synthetic BM-008 cross-tenant browser entity",
    locationId: "00000000-0000-4000-8000-000000000813",
    locationName: "Synthetic BM-008 cross-tenant browser location",
    locationType: "restaurant",
    timezone: "America/New_York",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  }).catch((error) => {
    if (error?.code !== "23505") throw error;
  });
  await provisionTenantPrimaryOwner(
    pool,
    foreignEvidenceTenantId,
    "00000000-0000-4000-8000-000000000779"
  ).catch((error) => {
    if (error?.code !== "23505") throw error;
  });
} finally { await pool.end(); }

const environment = {
  ...process.env,
  BM_ENV: "test",
  DATABASE_URL: testUrl.toString(),
  WORKER_DATABASE_URL: process.env.TEST_WORKER_DATABASE_URL,
  WORKER_ENABLED: "true",
  PRIVATE_OBJECT_STORAGE_ROOT: privateObjectStorageRoot,
  BETTER_AUTH_URL: "http://localhost:3100",
  AUTH_RP_ID: "localhost",
  AUTH_RP_ORIGIN: "http://localhost:3100",
  AUTH_MAIL_MODE: "capture"
};
const web = spawn(
  process.execPath,
  [resolve(root, "apps/web/node_modules/next/dist/bin/next"), "start", "--port", "3100"],
  { cwd: resolve(root, "apps/web"), env: environment, stdio: "inherit" }
);
const worker = spawn(process.execPath, [resolve(root, "apps/worker/dist/server.js")], {
  cwd: resolve(root, "apps/worker"),
  // This process exists for the shared health/readiness checks. Keep its poll
  // outside the test duration so the outage spec's proxy-bound worker is the
  // only consumer of the synthetic queue fixtures.
  env: { ...environment, WORKER_PORT: "3101", WORKER_POLL_INTERVAL_MS: "60000" },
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
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode ?? 1);
  return new Promise((resolveExit) => child.once("exit", (code) => resolveExit(code ?? 1)));
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    waitForExit(child),
    new Promise((resolveDelay) => setTimeout(resolveDelay, 5_000))
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

try {
  await Promise.all([
    waitFor("http://127.0.0.1:3100/api/ready"),
    waitFor("http://127.0.0.1:3101/ready"),
    waitFor("http://127.0.0.1:3102/health")
  ]);
  const playwright = spawn(
    process.execPath,
    [resolve(root, "node_modules/@playwright/test/cli.js"), "test", ...process.argv.slice(2).filter((arg) => arg !== "--")],
    { cwd: root, env: environment, stdio: "inherit" }
  );
  process.exitCode = await waitForExit(playwright);
} finally {
  await Promise.all([stop(web), stop(worker), stop(disabledWorker)]);
  await rm(privateObjectStorageRoot, { recursive: true, force: true });
}
