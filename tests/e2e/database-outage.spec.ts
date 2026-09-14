import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createDatabasePool, createTenantFoundation, executeFoundationCounterCommand } from "../../packages/database/dist/index.js";
import { databaseProxy } from "../support/database-proxy.js";

if (existsSync(".env")) process.loadEnvFile(".env");

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No test port");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  try { await exited; } finally { clearTimeout(timer); }
}

test("R2-02 running worker and web survive database loss and recover without restart", async ({ request }, testInfo) => {
  test.setTimeout(60_000);
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error("TEST_DATABASE_URL required");
  const workerDatabaseUrl = process.env.TEST_WORKER_DATABASE_URL;
  if (!workerDatabaseUrl) throw new Error("TEST_WORKER_DATABASE_URL required");
  const migrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
  if (!migrationDatabaseUrl) throw new Error("TEST_MIGRATION_DATABASE_URL required");
  const proxy = await databaseProxy(databaseUrl);
  const pool = createDatabasePool(databaseUrl);
  const workerInspector = createDatabasePool(workerDatabaseUrl);
  const queueInspector = createDatabasePool(migrationDatabaseUrl);
  const children: ChildProcess[] = [];
  let workerLog = "", webLog = "";
  try {
    const fixture = {
      tenantId: randomUUID(), tenantName: "Synthetic R2 outage tenant", actorId: randomUUID(),
      legalEntityId: randomUUID(), legalEntityName: "Synthetic R2 entity", locationId: randomUUID(),
      locationName: "Synthetic R2 location", locationType: "gas_station" as const,
      timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
      pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
    };
    await createTenantFoundation(pool, fixture);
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
    const worker = spawn(process.execPath, [resolve("apps/worker/dist/server.js")], {
      env: { ...process.env, WORKER_DATABASE_URL: workerDatabase.toString(), WORKER_ENABLED: "true",
        WORKER_PORT: String(workerPort), WORKER_POLL_INTERVAL_MS: "1000" },
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true
    });
    children.push(worker);
    worker.stdout?.on("data", (chunk: Buffer) => { workerLog += chunk.toString(); });
    worker.stderr?.on("data", (chunk: Buffer) => { workerLog += chunk.toString(); });
    const web = spawn(process.execPath, [resolve("apps/web/node_modules/next/dist/bin/next"), "start", "--port", String(webPort)], {
      cwd: resolve("apps/web"), env: { ...process.env, DATABASE_URL: proxy.url },
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true
    });
    children.push(web);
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
    // Observe the real backend idle before cutting its socket: this exercises
    // pg's asynchronous idle Pool error, not just a rejected polling query.
    await expect.poll(async () => {
      // PostgreSQL hides activity detail across ordinary login roles. Observe
      // the worker through its peer runtime role without granting stats/admin
      // privileges to the business application login.
      const result = await workerInspector.query(
        "SELECT state FROM pg_stat_activity WHERE application_name = $1",
        [applicationName]
      );
      return result.rows.length > 0 && result.rows.every((row) => row.state === "idle");
    }).toBe(true);
    const pid = worker.pid;
    proxy.interrupt();
    await expect.poll(() => workerLog).toContain("BM database idle pool error");
    await queueInspector.query(
      "UPDATE bm.outbox_deliveries SET available_at = now() WHERE event_id = $1", [queued.outboxEventId]);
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
    expect(await delivery(queued.outboxEventId)).toMatchObject({ status: "pending", attempt_count: 0, processed_at: null, effects: 0 });
    expect(worker.exitCode).toBeNull(); expect(worker.signalCode).toBeNull();
    expect(web.exitCode).toBeNull(); expect(web.signalCode).toBeNull();
    proxy.restore();
    await expect.poll(() => status(workerUrl + "/ready"), { timeout: 15_000 }).toBe(200);
    await expect.poll(() => status(webUrl + "/api/ready"), { timeout: 15_000 }).toBe(200);
    expect(await (await request.get(workerUrl + "/ready")).json()).toMatchObject({ lastFailure: null, processing: "ready" });
    await expect.poll(async () => (await delivery(queued.outboxEventId)).status, { timeout: 15_000 }).toBe("processed");
    expect(await delivery(queued.outboxEventId)).toMatchObject({ attempt_count: 1, effects: 1 });
    expect(workerLog).toContain("BM worker database recovered");
    expect(worker.pid).toBe(pid); expect(worker.exitCode).toBeNull(); expect(worker.signalCode).toBeNull();
    await testInfo.attach("outage-evidence", { contentType: "application/json", body: JSON.stringify({
      workerPid: pid, idlePoolErrorObserved: true, outageHealth: 200, outageReadiness: 503,
      restoredReadiness: 200, queuedEffectsDuringOutage: 0, queuedEffectsAfterRecovery: 1,
      boundedPollAttempts: proxy.blockedConnections - blockedBefore,
      mechanism: "Loopback TCP interruption; real PostgreSQL remains running"
    }, null, 2) });
  } finally {
    await Promise.all(children.map(stop));
    await pool.end(); await workerInspector.end(); await queueInspector.end(); await proxy.close();
    await testInfo.attach("worker-log", { body: workerLog, contentType: "text/plain" });
    await testInfo.attach("web-log", { body: webLog, contentType: "text/plain" });
  }
});
