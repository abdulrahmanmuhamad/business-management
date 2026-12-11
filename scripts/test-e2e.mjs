import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID,createECDH } from "node:crypto";
import {
  createDatabasePool,
  createTenantFoundation,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  withTenantTransaction
} from "../packages/database/dist/index.js";
import { loadEnvironment, requireTestReset } from "./environment.mjs";
import { outageDatabase } from "../tests/support/outage-database.mjs";
import { assertE2ePortsAvailable, serviceExitFailure } from "./e2e-service-ownership.mjs";
import { startContractRecorder } from "./contract-recorder.mjs";
import { checkRecording } from "./check-recorded-replies.mjs";

const root = resolve(import.meta.dirname, "..");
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
async function prepareFixtures() {
  const pool = createDatabasePool(testUrl.toString());
  const fixtureErrors = [];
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
  } catch (error) {
    fixtureErrors.push(error);
  } finally {
    try { await pool.end(); } catch (error) { fixtureErrors.push(error); }
  }
  if (fixtureErrors.length > 0) throw new AggregateError(fixtureErrors, "E2E fixture setup or pool cleanup failed.");
}

const children = [];
const errors = [];
let contractRecorder, contractRecording;
const isolated = outageDatabase(process.env, createDatabasePool);
// Reuse the guarded disposable-database lifecycle for the browser fixtures too.
// Integration tests intentionally retain invalid/rejected calendar histories;
// importing those into a newly started polling worker can block unrelated jobs.
// Never reset the configured database or any existing review data.
const browserDatabase = outageDatabase(process.env, createDatabasePool);
// Owner, 17 Nov 2026 (migration 154): managers now start with full access. Older browser suites prove narrow,
// step-by-step delegation, so the browser test database starts each new manager with areas switched off (test
// database only; see tests/support/narrow-managers.mjs). Suites testing the default name their store "[full managers]".
process.env.BM_TEST_NARROW_MANAGERS = "1";
let privateObjectStorageRoot;
try {
  await assertE2ePortsAvailable();
  await browserDatabase.setup();
  const fixtureEnvironment = Object.fromEntries(Object.entries(browserDatabase.environment)
    .map(([key, value]) => [key.replace(/^OUTAGE_/u, ""), value]));
  if (process.env.TEST_BOOTSTRAP_DATABASE_URL) {
    const bootstrap = new URL(process.env.TEST_BOOTSTRAP_DATABASE_URL);
    if (bootstrap.host !== testUrl.host || bootstrap.pathname !== testUrl.pathname) {
      throw new Error("Browser bootstrap must share the configured loopback test database.");
    }
    bootstrap.pathname = `/${browserDatabase.name}`;
    fixtureEnvironment.TEST_BOOTSTRAP_DATABASE_URL = bootstrap.toString();
  }
  testUrl.pathname = `/${browserDatabase.name}`;
  privateObjectStorageRoot = await mkdtemp(join(tmpdir(), "bm008-e2e-private-"));
  await prepareFixtures();
  await isolated.setup();
  const notificationTestKey=createECDH('prime256v1');notificationTestKey.generateKeys();
  const environment = {
    ...process.env,
    ...fixtureEnvironment,
    ...isolated.environment,
    BM_ENV: "test",
    // This runner has already required a fresh loopback *_test database. Only
    // the dedicated onboarding fixture identities may enter its new UI/routes.
    CUSTOMER_ONBOARDING_UI_ENABLED: "true",
    CUSTOMER_ONBOARDING_UI_ALLOWED_USERS: "b7600000-0000-4000-8000-000000000001,b7600000-0000-4000-8000-000000000002",
    // Browser notification tests stub PushManager: this key never enrolls a real endpoint.
    NOTIFICATION_PUSH_PUBLIC_KEY:notificationTestKey.getPublicKey().toString('base64url'),
    NOTIFICATION_EXTERNAL_ENABLED:'false',
    NOTIFICATION_CAPTURE_ROOT:'',
    // Settings offer only channels the worker reports; browser tests stub delivery, so it reports these as set up.
    NOTIFICATION_TEST_CHANNELS:'email,push,accountant_email',
    DATABASE_URL: testUrl.toString(),
    WORKER_DATABASE_URL: fixtureEnvironment.TEST_WORKER_DATABASE_URL,
    WORKER_ENABLED: "true",
    PRIVATE_OBJECT_STORAGE_ROOT: privateObjectStorageRoot,
    // QuickBooks (owner, 21 Nov 2026): Intuit is stood in for by tests/e2e/accountant-quickbooks.spec.ts on this port.
    QUICKBOOKS_TEST_ORIGIN: "http://127.0.0.1:3199",
    BETTER_AUTH_URL: "http://localhost:3100",
    AUTH_RP_ID: "localhost",
    AUTH_RP_ORIGIN: "http://localhost:3100",
    AUTH_MAIL_MODE: "capture"
  };
  launch(
    process.execPath,
    [resolve(root, "apps/web/node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.2", "--port", "3100"],
    { cwd: resolve(root, "apps/web"), env: environment, stdio: "inherit" }
  );
  // Plan W12: the browser reaches the app through a proxy that records every /api/v1 exchange for the contract check.
  // The app keeps port 3100 on a second loopback address, so the URLs it builds (invitation links) are unchanged.
  await mkdir(join(root, ".local"), { recursive: true });
  contractRecording = join(root, ".local", `api-exchanges-${randomUUID()}.jsonl`);
  contractRecorder = await startContractRecorder({ listenHost: "127.0.0.1", listenPort: 3100, targetHost: "127.0.0.2", targetPort: 3100, file: contractRecording });
  const sharedWorkerUrl = new URL(fixtureEnvironment.TEST_WORKER_DATABASE_URL);
  const sharedWorkerName = `bm_e2e_shared_${randomUUID()}`;
  sharedWorkerUrl.searchParams.set("application_name", sharedWorkerName);
  const worker = launch(process.execPath, [resolve(root, "apps/worker/dist/server.js")], {
    cwd: resolve(root, "apps/worker"),
    // Exercise normal polling throughout the suite. Outage fixtures have their
    // own database; readiness must not depend on delaying this enabled worker.
    env: { ...environment, WORKER_DATABASE_URL: sharedWorkerUrl.toString(), WORKER_PORT: "3101", WORKER_POLL_INTERVAL_MS: "250" },
    stdio: "inherit"
  });
  launch(process.execPath, [resolve(root, "apps/worker/dist/server.js")], {
    cwd: resolve(root, "apps/worker"),
    env: { ...environment, WORKER_PORT: "3102", WORKER_ENABLED: "false" },
    stdio: "inherit"
  });

  const serviceFailure = serviceExitFailure([...children]);
  await Promise.race([serviceFailure, Promise.all([
    waitFor("http://127.0.0.1:3100/api/ready"),
    waitFor("http://127.0.0.1:3101/ready"),
    waitFor("http://127.0.0.1:3102/health")
  ])]);
  console.log(`Shared E2E worker PID ${worker.child.pid}; database ${testUrl.hostname}:${testUrl.port}${testUrl.pathname}; poll 250ms`);
  const playwright = launch(
    process.execPath,
    [resolve(root, "node_modules/@playwright/test/cli.js"), "test", ...process.argv.slice(2).filter((arg) => arg !== "--")],
    { cwd: root, env: { ...environment, E2E_SHARED_WORKER_PID: String(worker.child.pid), E2E_SHARED_WORKER_NAME: sharedWorkerName }, stdio: "inherit" }
  );
  const result = await Promise.race([playwright.completed, serviceFailure]);
  if (result.error !== undefined) throw result.error;
  if (result.code !== 0) throw new Error(`Playwright failed (exit ${result.code}, signal ${result.signal}).`);
  await contractRecorder.close(); contractRecorder = undefined;
  const contract = await checkRecording(contractRecording);
  for (const [key, texts] of contract.problems) for (const text of texts) console.error(`Contract: ${key}: ${text}`);
  // Post-#252 audit CP13: every observed exchange is in exactly one class; incomplete evidence fails like a disagreement.
  const c = contract.checked, exemptTotal = Object.values(c.exempt).reduce((sum, n) => sum + n, 0);
  console.log(`Contract check: ${c.observed} observed = ${c.validated} validated + ${exemptTotal} exempt ${JSON.stringify(c.exempt)} + ${c.incomplete} incomplete + ${c.failed} failed; ${c.exchanges} across ${contract.operationsSeen} operations; ${c.replies} JSON reply bodies and ${c.requests} accepted request bodies checked; ${contract.problems.size} operations disagree.`);
  if (contract.problems.size > 0 || c.incomplete > 0 || c.observed !== c.validated + exemptTotal + c.incomplete + c.failed)
    throw new Error(`Recorded API exchanges disagree with openapi.json for ${contract.problems.size} operations, ${c.incomplete} incomplete (recording: ${contractRecording}).`);
} catch (error) {
  errors.push(error);
} finally {
  if (contractRecorder !== undefined) await contractRecorder.close().catch((error) => errors.push(error));
  const stopped = await Promise.allSettled(children.map(stop));
  for (const result of stopped) if (result.status === "rejected") errors.push(result.reason);
  try { await isolated.close(); } catch (error) { errors.push(error); }
  try { await browserDatabase.close(); } catch (error) { errors.push(error); }
  if (privateObjectStorageRoot !== undefined) {
    let mayRemove = errors.length === 0;
    if (errors.length > 0) {
      try {
        const retained = join(root, ".local", "e2e-failure-evidence", randomUUID());
        await mkdir(retained, { recursive: true });
        await cp(privateObjectStorageRoot, retained, { recursive: true });
        mayRemove = true;
        console.log(`E2E private fixture evidence preserved: ${retained}`);
      } catch (error) { errors.push(error); }
    }
    if (mayRemove) {
      try { await rm(privateObjectStorageRoot, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    } else console.error(`E2E fixture evidence remains at ${privateObjectStorageRoot}; preservation failed.`);
  }
}
if (errors.length > 0) throw new AggregateError(errors, "E2E run or cleanup failed.");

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

function launch(command, args, options) {
  const child = spawn(command, args, { ...options, windowsHide: true });
  // Fulfilled outcomes attach error handling immediately, even while siblings
  // are starting; an early child failure cannot become an unhandled rejection.
  const completed = new Promise((resolveExit) => {
    let failure;
    child.once("error", (error) => { failure = error; });
    child.once("close", (code, signal) => resolveExit({ code, signal, error: failure }));
  });
  const owned = { child, completed };
  children.push(owned);
  return owned;
}

async function stop({ child, completed }) {
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    try { await completed; } finally { clearTimeout(timer); }
  }
  const result = await completed;
  if (result.error !== undefined) throw result.error;
}
