import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createDatabasePool, createTenantFoundation, executeFoundationCounterCommand } from "../../packages/database/dist/index.js";
import type { DatabasePool } from "../../packages/database/dist/index.js";
import { databaseProxy } from "../support/database-proxy.js";
import { idlePoolBarrier } from "../support/idle-pool-barrier.mjs";

if (existsSync(".env")) process.loadEnvFile(".env");

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No test port");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}
function track(child: ChildProcess) {
  const completed = new Promise<{ error?: Error }>((resolve) => {
    let failure: Error | undefined;
    child.once("error", (error) => { failure = error; });
    child.once("close", () => resolve(failure === undefined ? {} : { error: failure }));
  });
  return { child, completed };
}
async function stop({ child, completed }: ReturnType<typeof track>) {
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    try { await completed; } finally { clearTimeout(timer); }
  }
  const result = await completed;
  if (result.error !== undefined) throw result.error;
}

test("R2-02 running worker and web survive database loss and recover without restart", async ({ request }, testInfo) => {
  test.setTimeout(60_000);
  const databaseUrl = process.env.OUTAGE_TEST_DATABASE_URL;
  const workerDatabaseUrl = process.env.OUTAGE_TEST_WORKER_DATABASE_URL;
  const migrationDatabaseUrl = process.env.OUTAGE_TEST_MIGRATION_DATABASE_URL;
  if (!databaseUrl || !workerDatabaseUrl || !migrationDatabaseUrl) {
    throw new Error("Dedicated OUTAGE_TEST_DATABASE_URL, worker and migration URLs required; run pnpm test:e2e.");
  }
  const sharedDatabaseUrl = process.env.TEST_DATABASE_URL;
  const sharedMigrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
  const sharedWorkerName = process.env.E2E_SHARED_WORKER_NAME;
  const sharedWorkerPid = Number(process.env.E2E_SHARED_WORKER_PID);
  if (!sharedDatabaseUrl || !sharedMigrationUrl || !sharedWorkerName || !Number.isSafeInteger(sharedWorkerPid) || sharedWorkerPid <= 0) {
    throw new Error("Normal E2E runner database and active shared-worker identity required.");
  }
  const dedicatedUrl = new URL(databaseUrl);
  for (const url of [workerDatabaseUrl, migrationDatabaseUrl].map((value) => new URL(value))) {
    expect(url.host).toBe(dedicatedUrl.host); expect(url.pathname).toBe(dedicatedUrl.pathname);
  }
  expect(dedicatedUrl.pathname).toMatch(/^\/bm_outage_[a-f0-9]{32}_test$/u);
  expect(dedicatedUrl.pathname).not.toBe(new URL(sharedDatabaseUrl).pathname);
  const children: ReturnType<typeof track>[] = [];
  const pools: DatabasePool[] = [];
  const errors: unknown[] = [];
  const evidence: Record<string, unknown> = {};
  const barrierEvidence: Record<string, unknown>[] = [];
  evidence.barrier = barrierEvidence;
  const barrierId = randomUUID();
  let barrier: ReturnType<typeof idlePoolBarrier> | undefined;
  let proxy: Awaited<ReturnType<typeof databaseProxy>> | undefined;
  const competingTenantId = randomUUID();
  let workerLog = "", webLog = "";
  try {
    proxy = await databaseProxy(databaseUrl);
    const pool = createDatabasePool(databaseUrl); pools.push(pool);
    const workerInspector = createDatabasePool(workerDatabaseUrl); pools.push(workerInspector);
    const queueInspector = createDatabasePool(migrationDatabaseUrl); pools.push(queueInspector);
    const sharedPool = createDatabasePool(sharedDatabaseUrl); pools.push(sharedPool);
    const sharedInspector = createDatabasePool(sharedMigrationUrl); pools.push(sharedInspector);
    const fixture = {
      tenantId: randomUUID(), tenantName: "Synthetic R2 outage tenant", actorId: randomUUID(),
      legalEntityId: randomUUID(), legalEntityName: "Synthetic R2 entity", locationId: randomUUID(),
      locationName: "Synthetic R2 location", locationType: "gas_station" as const,
      timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
      pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
    };
    await createTenantFoundation(pool, fixture);
    const competingFixture = { ...fixture, tenantId: competingTenantId, tenantName: "Synthetic ordinary E2E worker proof" };
    await createTenantFoundation(sharedPool, competingFixture);
    const enqueue = () => executeFoundationCounterCommand(pool, {
      ...fixture, counterId: randomUUID(), name: "Synthetic outage counter", delta: "1",
      expectedVersion: 0, idempotencyKey: randomUUID()
    });
    const delivery = async (eventId: string) => (await queueInspector.query(
      `SELECT status, attempt_count, processed_at,
        (SELECT count(*)::int FROM bm.consumer_effects
          WHERE tenant_id = $1 AND event_id = $2) AS effects
        FROM bm.outbox_deliveries WHERE tenant_id = $1 AND event_id = $2`,
      [fixture.tenantId, eventId]
    )).rows[0];
    const first = await enqueue();
    const queued = await enqueue();
    Object.assign(evidence, { tenantId: fixture.tenantId, competingTenantId, firstEventId: first.outboxEventId, queuedEventId: queued.outboxEventId,
      outageDatabase: dedicatedUrl.pathname.slice(1), upstream: `${dedicatedUrl.hostname}:${dedicatedUrl.port}`,
      sharedDatabase: new URL(sharedDatabaseUrl).pathname.slice(1), sharedWorkerPid, sharedWorkerName, sharedPollIntervalMs: 250 });
    await queueInspector.query(
      "UPDATE bm.outbox_deliveries SET available_at = now() + interval '1 hour' WHERE event_id = $1", [queued.outboxEventId]);
    const workerPort = await freePort(), webPort = await freePort();
    const workerUrl = `http://127.0.0.1:${workerPort}`, webUrl = `http://127.0.0.1:${webPort}`;
    const applicationName = "bm005_r2_" + randomUUID();
    const proxyDatabase = new URL(proxy.url);
    const workerDatabase = new URL(workerDatabaseUrl);
    workerDatabase.hostname = proxyDatabase.hostname;
    workerDatabase.port = proxyDatabase.port;
    workerDatabase.searchParams.set("application_name", applicationName);
    const worker = spawn(process.execPath, ["--import", pathToFileURL(resolve("tests/support/idle-pool-barrier.mjs")).href,
      resolve("apps/worker/dist/server.js")], {
      env: { ...process.env, WORKER_DATABASE_URL: workerDatabase.toString(), WORKER_ENABLED: "true",
        WORKER_PORT: String(workerPort), WORKER_POLL_INTERVAL_MS: "1000", BM_OUTAGE_BARRIER_ID: barrierId },
      stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true
    });
    children.push(track(worker));
    barrier = idlePoolBarrier(worker, barrierId, barrierEvidence);
    Object.assign(evidence, { workerPid: worker.pid, workerPort, proxyPort: proxyDatabase.port, applicationName });
    worker.stdout?.on("data", (chunk: Buffer) => { workerLog += chunk.toString(); });
    worker.stderr?.on("data", (chunk: Buffer) => { workerLog += chunk.toString(); });
    const web = spawn(process.execPath, [resolve("apps/web/node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", String(webPort)], {
      cwd: resolve("apps/web"), env: { ...process.env, DATABASE_URL: proxy.url },
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true
    });
    children.push(track(web));
    Object.assign(evidence, { webPid: web.pid, webPort });
    web.stdout?.on("data", (chunk: Buffer) => { webLog += chunk.toString(); });
    web.stderr?.on("data", (chunk: Buffer) => { webLog += chunk.toString(); });
    const status = async (url: string) => {
      try { return (await request.get(url, { timeout: 10_000 })).status(); } catch { return 0; }
    };
    await expect.poll(() => status(workerUrl + "/ready"), { timeout: 15_000 }).toBe(200);
    await expect.poll(() => status(webUrl + "/api/ready"), { timeout: 15_000 }).toBe(200);
    expect(await (await request.get(workerUrl + "/health")).json()).toEqual({ service: "worker", status: "alive" });
    await expect.poll(async () => (await delivery(first.outboxEventId)).effects).toBe(1);
    expect(await delivery(first.outboxEventId)).toMatchObject({ status: "processed", attempt_count: 1 });
    // The child holds new acquisitions until the real pool error is observed.
    // Its acknowledgement follows completed release and transaction finalizers.
    const idle = await barrier.arm();
    expect(idle).toMatchObject({ checkedOut: 0, transit: 0, waiting: 0 });
    const pid = worker.pid;
    proxy.interrupt();
    barrierEvidence.push({ id: barrierId, phase: "interrupted", workerPid: pid });
    const poolError = await barrier.poolError();
    expect(poolError.admittedSinceIdle).toBe(0);
    expect(poolError.admitted).toBe(idle.admitted);
    expect(idle.backendPids).toContain(poolError.backendPid);
    await expect.poll(() => workerLog).toContain("BM database idle pool error");
    await barrier.release();
    expect(barrierEvidence.map((entry) => entry.phase)).toEqual(["armed", "idle", "interrupted", "pool-error", "released"]);
    await queueInspector.query(
      "UPDATE bm.outbox_deliveries SET available_at = now() WHERE event_id = $1", [queued.outboxEventId]);
    // The enabled ordinary worker must consume a real event while this proxy is
    // interrupted. An idle health listener or a long poll delay is not evidence.
    const competing = await executeFoundationCounterCommand(sharedPool, {
      ...competingFixture, counterId: randomUUID(), name: "Synthetic competing counter", delta: "1",
      expectedVersion: 0, idempotencyKey: randomUUID()
    });
    const inspectCompetitor = sharedInspector;
    const competingDelivery = async () => (await inspectCompetitor.query(
      `SELECT status, attempt_count, (SELECT count(*)::int FROM bm.consumer_effects
        WHERE tenant_id = $1 AND event_id = $2) AS effects FROM bm.outbox_deliveries
        WHERE tenant_id = $1 AND event_id = $2`, [competingTenantId, competing.outboxEventId]
    )).rows[0];
    await expect.poll(competingDelivery).toMatchObject({ status: "processed", attempt_count: 1, effects: 1 });
    const sharedActivity = (await workerInspector.query(
      "SELECT pid, datname, application_name, state FROM pg_stat_activity WHERE application_name = $1", [sharedWorkerName]
    )).rows;
    expect(sharedActivity.length).toBeGreaterThan(0);
    expect(sharedActivity.every((row) => row.datname === new URL(sharedDatabaseUrl).pathname.slice(1))).toBe(true);
    Object.assign(evidence, { competingEventId: competing.outboxEventId, competingDelivery: await competingDelivery(), sharedActivity });
    const unavailable = await request.get(workerUrl + "/ready");
    expect(unavailable.status()).toBe(503);
    expect(await unavailable.json()).toMatchObject({ status: "unavailable", processing: "unavailable", database: "unavailable" });
    expect((await unavailable.json()).lastFailure).not.toBeNull();
    expect(await status(webUrl + "/api/ready")).toBe(503);
    expect(await status(webUrl + "/api/health")).toBe(200);
    expect(await status(workerUrl + "/health")).toBe(200);
    const blockedBefore = proxy.blockedConnections;
    await new Promise((resolve) => setTimeout(resolve, 4500));
    expect(proxy.blockedConnections - blockedBefore).toBeGreaterThan(0);
    expect(proxy.blockedConnections - blockedBefore).toBeLessThanOrEqual(2);
    expect(workerLog).toContain("BM worker poll_failed");
    evidence.deliveryDuringOutage = await delivery(queued.outboxEventId);
    expect(evidence.deliveryDuringOutage).toMatchObject({ status: "pending", attempt_count: 0, processed_at: null, effects: 0 });
    expect(worker.exitCode).toBeNull(); expect(worker.signalCode).toBeNull();
    expect(web.exitCode).toBeNull(); expect(web.signalCode).toBeNull();
    proxy.restore();
    await expect.poll(() => status(workerUrl + "/ready"), { timeout: 15_000 }).toBe(200);
    await expect.poll(() => status(webUrl + "/api/ready"), { timeout: 15_000 }).toBe(200);
    expect(await (await request.get(workerUrl + "/ready")).json()).toMatchObject({ lastFailure: null, processing: "ready" });
    await expect.poll(async () => (await delivery(queued.outboxEventId)).status, { timeout: 15_000 }).toBe("processed");
    expect(await delivery(queued.outboxEventId)).toMatchObject({ attempt_count: 1, effects: 1 });
    evidence.deliveryAfterRecovery = await delivery(queued.outboxEventId);
    barrierEvidence.push({ id: barrierId, phase: "recovered", workerPid: worker.pid,
      delivery: evidence.deliveryAfterRecovery });
    const isolatedWorkerActivity = (await workerInspector.query(
      `SELECT pid, datname, application_name FROM pg_stat_activity
        WHERE datname = current_database() AND usename = current_user AND pid <> pg_backend_pid()`
    )).rows;
    expect(isolatedWorkerActivity.length).toBeGreaterThan(0);
    expect(isolatedWorkerActivity.every((row) => row.application_name === applicationName)).toBe(true);
    evidence.isolatedWorkerActivity = isolatedWorkerActivity;
    expect(workerLog).toContain("BM worker database recovered");
    expect(worker.pid).toBe(pid); expect(worker.exitCode).toBeNull(); expect(worker.signalCode).toBeNull();
    Object.assign(evidence, {
      workerPid: pid, idlePoolErrorObserved: true, outageHealth: 200, outageReadiness: 503,
      restoredReadiness: 200, queuedEffectsDuringOutage: 0, queuedEffectsAfterRecovery: 1,
      boundedPollAttempts: proxy.blockedConnections - blockedBefore,
      mechanism: "Loopback TCP interruption; real PostgreSQL remains running"
    });
  } catch (error) {
    errors.push(error);
  } finally {
    async function attempt(action: () => Promise<unknown>) { try { await action(); } catch (error) { errors.push(error); } }
    await attempt(async () => { await barrier?.close(); });
    for (const result of await Promise.allSettled(children.map(stop))) if (result.status === "rejected") errors.push(result.reason);
    // Ordinary E2E fixtures retain immutable audit/history, like the other
    // browser scenarios. Record this fixture's identity; never bypass those
    // guards or reset the shared database during another scenario's teardown.
    for (const result of await Promise.allSettled(pools.map((pool) => pool.end()))) if (result.status === "rejected") errors.push(result.reason);
    await attempt(async () => { await proxy?.close(); });
    evidence.childExits = children.map(({ child }) => ({ pid: child.pid, exitCode: child.exitCode, signal: child.signalCode }));
    await attempt(() => testInfo.attach("outage-evidence", { contentType: "application/json", body: JSON.stringify(evidence, null, 2) }));
    await attempt(() => testInfo.attach("worker-log", { body: workerLog, contentType: "text/plain" }));
    await attempt(() => testInfo.attach("web-log", { body: webLog, contentType: "text/plain" }));
  }
  if (errors.length > 0) throw new AggregateError(errors, "Outage scenario or cleanup failed.");
});
