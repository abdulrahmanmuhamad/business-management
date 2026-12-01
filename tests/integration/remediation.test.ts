import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createDatabasePool, createTenantFoundation, executeFoundationCounterCommand,
  processOneEvidenceJobEnqueue, processOneEvidenceNoopJob,
  processOneEvidenceVerificationJobEnqueue, processOneFoundationDelivery,
  withTenantTransaction, withWorkerTransaction
} from "@bm/database";
import type { TenantFoundationInput, FoundationDeliveryHandler } from "@bm/database";
import { OptimisticConflictError } from "@bm/domain";
import { createLocalPrivateObjectStorage } from "@bm/integrations";
import { parseWorkerConfig } from "../../apps/worker/src/config.js";
import { processOneEvidenceVerificationWork } from "../../apps/worker/src/evidence-verification.js";
import { createWorkerRuntime } from "../../apps/worker/src/runtime.js";
import { databaseProxy } from "../support/database-proxy.js";
import { outageDatabase } from "../support/outage-database.mjs";

if (existsSync(".env")) process.loadEnvFile(".env");
// Availability-delayed retries from other files must not enter this worker's
// readiness assertions. Draining currently claimable work cannot isolate them.
const isolated = outageDatabase(process.env, createDatabasePool);
const databaseUrl = isolated.environment.OUTAGE_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required.");
const workerDatabaseUrl = isolated.environment.OUTAGE_TEST_WORKER_DATABASE_URL;
if (!workerDatabaseUrl) throw new Error("TEST_WORKER_DATABASE_URL is required.");
const migrationDatabaseUrl = isolated.environment.OUTAGE_TEST_MIGRATION_DATABASE_URL;
if (!migrationDatabaseUrl) throw new Error("TEST_MIGRATION_DATABASE_URL is required.");
const pool = createDatabasePool(databaseUrl);
const workerPool = createDatabasePool(workerDatabaseUrl);
const inspectorPool = createDatabasePool(migrationDatabaseUrl);
const privateObjectStorageRoot = process.cwd() + "/.local/bm008-remediation-worker";
const privateObjectStorage = createLocalPrivateObjectStorage(privateObjectStorageRoot);
beforeAll(() => isolated.setup());
beforeEach(async () => {
  for (let index = 0; index < 500; index += 1) {
    if ((await processOneFoundationDelivery(workerPool)).status === "idle") break;
  }
});
afterAll(async () => {
  try { await Promise.all([pool.end(), workerPool.end(), inspectorPool.end()]); }
  finally { await isolated.close(); }
});

async function fixture(locationType: TenantFoundationInput["locationType"] = "gas_station") {
  const input = {
    tenantId: randomUUID(), tenantName: "Synthetic remediation tenant",
    actorId: randomUUID(), legalEntityId: randomUUID(), legalEntityName: "Synthetic remediation entity",
    locationId: randomUUID(), locationName: "Synthetic remediation location",
    locationType, timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
    pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
  };
  await createTenantFoundation(pool, input);
  return input;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function command(f: Fixture) {
  return { ...f, counterId: randomUUID(), name: "Synthetic remediation counter",
    delta: "1", expectedVersion: 0, idempotencyKey: randomUUID() };
}
async function secondLocation(f: Fixture) {
  const id = randomUUID();
  await withTenantTransaction(pool, f.tenantId, (client) => client.query(
    `INSERT INTO bm.locations
       (tenant_id, id, legal_entity_id, name, location_type, timezone, currency,
        currency_precision, pnc_window_cutoff, business_day_cutoff)
     SELECT tenant_id, $2, legal_entity_id, 'Synthetic A2 restaurant', 'restaurant', timezone,
            currency, currency_precision, pnc_window_cutoff, business_day_cutoff
       FROM bm.locations WHERE id = $1`, [f.locationId, id]
  ));
  return id;
}
async function delivery(f: Fixture, eventId: string) {
  const result = await inspectorPool.query(
    `SELECT status, attempt_count, last_error, locked_at, failed_at, quarantined_at,
            extract(epoch FROM available_at - failed_at)::int AS retry_seconds,
            (SELECT count(*)::int FROM bm.consumer_effects
              WHERE tenant_id = $1 AND event_id = $2) AS effects
       FROM bm.outbox_deliveries WHERE tenant_id = $1 AND event_id = $2`,
    [f.tenantId, eventId]
  );
  return result.rows[0];
}

describe("QA-01 and QA-03 authoritative locations", () => {
  it.each(["gas_station", "restaurant"] as const)("stores frozen location type %s", async (type) => {
    const f = await fixture(type);
    const result = await withTenantTransaction(pool, f.tenantId, (client) =>
      client.query("SELECT location_type FROM bm.locations WHERE id = $1", [f.locationId]));
    expect(result.rows[0]?.location_type).toBe(type);
  });
  it.each(["store", "office", "warehouse", "other"])("rejects legacy location type %s in SQL and runtime input", async (type) => {
    const f = await fixture();
    await expect(withTenantTransaction(pool, f.tenantId, (client) =>
      client.query("UPDATE bm.locations SET location_type = $1 WHERE id = $2", [type, f.locationId])
    )).rejects.toThrow(/locations_location_type_check/u);
    await expect(createTenantFoundation(pool, {
      ...f, locationType: type as TenantFoundationInput["locationType"]
    })).rejects.toThrow("Location type must be gas_station or restaurant");
  });
  it("rejects mismatched location without changing state, audit, outbox or idempotency; accepts authoritative location", async () => {
    const f = await fixture();
    const a2 = await secondLocation(f);
    const initial = command(f);
    await executeFoundationCounterCommand(pool, initial);
    const correction = { ...initial, expectedVersion: 1, delta: "2", idempotencyKey: randomUUID() };
    await expect(executeFoundationCounterCommand(pool, { ...correction, locationId: a2 }))
      .rejects.toThrow("not found in the requested location");
    await withTenantTransaction(pool, f.tenantId, async (client) => {
      expect((await client.query("SELECT location_id, value::text, version FROM bm.foundation_counters WHERE id = $1",
        [initial.counterId])).rows).toEqual([{ location_id: f.locationId, value: "1", version: 1 }]);
      expect((await client.query("SELECT location_id FROM bm.audit_events")).rows).toEqual([{ location_id: f.locationId }]);
      expect((await client.query("SELECT location_id FROM bm.outbox_events")).rows).toEqual([{ location_id: f.locationId }]);
      expect((await client.query("SELECT idempotency_key FROM bm.idempotency_records")).rows)
        .toEqual([{ idempotency_key: initial.idempotencyKey }]);
    });
    expect((await inspectorPool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM bm.outbox_deliveries WHERE tenant_id = $1",
      [f.tenantId]
    )).rows[0]?.count).toBe(1);
    // The rejected key is available for a legitimate command because it rolled back.
    const valid = await executeFoundationCounterCommand(pool, correction);
    expect(valid).toMatchObject({ value: "3", version: 2 });
    expect(await executeFoundationCounterCommand(pool, correction)).toEqual(valid);
    await withTenantTransaction(pool, f.tenantId, async (client) => {
      for (const table of ["audit_events", "outbox_events"]) {
        expect((await client.query(`SELECT location_id FROM bm.${table}`)).rows)
          .toEqual([{ location_id: f.locationId }, { location_id: f.locationId }]);
      }
    });
    await expect(withTenantTransaction(pool, f.tenantId, (client) =>
      client.query("UPDATE bm.foundation_counters SET location_id = $1 WHERE id = $2", [a2, initial.counterId])
    )).rejects.toThrow("identity and location are immutable");
  });
});

describe("tenant and transaction regression", () => {
  it("permits only one concurrent correction at the expected version", async () => {
    const f = await fixture();
    const initial = command(f);
    await executeFoundationCounterCommand(pool, initial);
    const corrections = ["2", "3"].map((delta) => ({
      ...initial, delta, expectedVersion: 1, idempotencyKey: randomUUID()
    }));
    const outcomes = await Promise.allSettled(corrections.map((item) => executeFoundationCounterCommand(pool, item)));
    expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((item) => item.status === "rejected");
    expect(rejected?.status === "rejected" && rejected.reason).toBeInstanceOf(OptimisticConflictError);
    await withTenantTransaction(pool, f.tenantId, async (client) => {
      expect((await client.query("SELECT version FROM bm.foundation_counters WHERE id = $1", [initial.counterId])).rows)
        .toEqual([{ version: 2 }]);
      for (const table of ["audit_events", "outbox_events", "idempotency_records"]) {
        expect((await client.query(`SELECT count(*)::int AS count FROM bm.${table}`)).rows[0]?.count).toBe(2);
      }
    });
    expect((await inspectorPool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM bm.outbox_deliveries WHERE tenant_id = $1",
      [f.tenantId]
    )).rows[0]?.count).toBe(2);
  });
  it("cleans transaction-local context on the same pooled connection after commit and rollback", async () => {
    const f = await fixture();
    const single = createDatabasePool(databaseUrl);
    single.options.max = 1;
    try {
      const baseline = (await single.query("SELECT pg_backend_pid() AS pid, current_user AS role")).rows[0];
      for (const rollback of [false, true]) {
        const transaction = withTenantTransaction(single, f.tenantId, async (client) => {
          expect((await client.query("SELECT pg_backend_pid() AS pid, bm.current_tenant_id() AS tenant")).rows[0])
            .toEqual({ pid: baseline.pid, tenant: f.tenantId });
          if (rollback) throw new Error("Synthetic rollback");
        });
        if (rollback) await expect(transaction).rejects.toThrow("Synthetic rollback"); else await transaction;
        expect((await single.query("SELECT pg_backend_pid() AS pid, current_user AS role, NULLIF(current_setting('app.tenant_id', true), '') AS tenant")).rows[0])
          .toEqual({ ...baseline, tenant: null });
        const next = await single.connect();
        try {
          await next.query("BEGIN");
          await next.query("SET LOCAL ROLE bm_app");
          expect((await next.query("SELECT id FROM bm.locations")).rowCount).toBe(0);
        } finally { await next.query("ROLLBACK"); next.release(); }
      }
    } finally { await single.end(); }
  });
  it("keeps runtime credentials separate from schema and migration privileges", async () => {
    const runtime = (await pool.query(
      "SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname = current_user"
    )).rows[0];
    expect(runtime).toEqual({ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false });
    await expect(pool.query("SELECT * FROM bm_migrations.applied")).rejects.toThrow(/permission denied/u);
    const f = await fixture();
    await expect(withTenantTransaction(pool, f.tenantId, (client) =>
      client.query("ALTER TABLE bm.locations DISABLE ROW LEVEL SECURITY")
    )).rejects.toThrow(/must be owner/u);
  });
  it("rejects and discards an interrupted checked-out transaction without committing partial work", async () => {
    const f = await fixture();
    const proxy = await databaseProxy(databaseUrl);
    const interruptedPool = createDatabasePool(proxy.url);
    try {
      await expect(withTenantTransaction(interruptedPool, f.tenantId, async (client) => {
        await client.query("INSERT INTO bm.tenant_settings (tenant_id, key, value) VALUES ($1, 'r2_interrupted', '{}')", [f.tenantId]);
        proxy.interrupt();
        await client.query("SELECT pg_sleep(1)");
      })).rejects.toThrow(/Connection terminated|not queryable|ECONNRESET/iu);
      proxy.restore();
      await withTenantTransaction(interruptedPool, f.tenantId, async (client) => {
        expect((await client.query("SELECT key FROM bm.tenant_settings WHERE key = 'r2_interrupted'")).rowCount).toBe(0);
      });
      expect((await interruptedPool.query("SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant")).rows[0]?.tenant).toBeNull();
    } finally { await interruptedPool.end(); await proxy.close(); }
  });
  it("separates identical actor and idempotency keys between tenants", async () => {
    const a = await fixture(), b = await fixture();
    const actorId = randomUUID(), idempotencyKey = randomUUID();
    const first = { ...command(a), actorId, idempotencyKey };
    const second = { ...command(b), actorId, idempotencyKey, delta: "2" };
    const [x, y] = await Promise.all([
      executeFoundationCounterCommand(pool, first), executeFoundationCounterCommand(pool, second)
    ]);
    expect(x.value).toBe("1"); expect(y.value).toBe("2");
    expect(await executeFoundationCounterCommand(pool, first)).toEqual(x);
    expect(await executeFoundationCounterCommand(pool, second)).toEqual(y);
  });
});

describe("QA-05 delivery lifecycle", () => {
  it("derives a foundation claim from the row, hides its token, and rejects a guessed settlement", async () => {
    const f = await fixture();
    const event = await executeFoundationCounterCommand(pool, command(f));
    const claimed = await withWorkerTransaction(workerPool, async (client) => {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [randomUUID()]);
      await client.query("SELECT set_config('app.worker_service', 'forged-foundation-service', true)");
      return client.query<{ result: {
        status: "claimed"; tenant_id: string; event_id: string;
        lease_token: string; worker_principal: string;
      } }>("SELECT bm.queue_claim_next_foundation_delivery() AS result");
    });
    const capability = claimed.rows[0]?.result;
    expect(capability).toMatchObject({
      status: "claimed", tenant_id: f.tenantId, event_id: event.outboxEventId,
      worker_principal: "bm_test_worker_runtime"
    });
    if (capability === undefined) throw new Error("Expected a foundation delivery capability.");
    await expect(withWorkerTransaction(workerPool, (client) => client.query(
      "SELECT lease_token, claimed_by_service FROM bm.outbox_deliveries WHERE event_id = $1",
      [event.outboxEventId]
    ))).rejects.toThrow(/permission denied/u);
    const guessed = await withWorkerTransaction(workerPool, (client) => client.query<{ settled: boolean }>(
      "SELECT bm.queue_settle_foundation_delivery_success($1, $2) AS settled",
      [event.outboxEventId, randomUUID()]
    ));
    expect(guessed.rows[0]?.settled).toBe(false);
    const copied = await withWorkerTransaction(workerPool, (client) => client.query<{ settled: boolean }>(
      "SELECT bm.queue_settle_foundation_delivery_success($1, $2) AS settled",
      [event.outboxEventId, capability.lease_token]
    ));
    expect(copied.rows[0]?.settled).toBe(true);
    expect(await delivery(f, event.outboxEventId)).toMatchObject({ status: "processed", effects: 1 });
  });

  it("reclaims an expired foundation capability and rejects the stale token", async () => {
    const f = await fixture();
    const event = await executeFoundationCounterCommand(pool, command(f));
    const first = await withWorkerTransaction(workerPool, (client) => client.query<{ result: {
      status: "claimed"; lease_token: string;
    } }>("SELECT bm.queue_claim_next_foundation_delivery() AS result"));
    const firstClaim = first.rows[0]?.result;
    if (firstClaim === undefined) throw new Error("Expected first foundation capability.");
    await inspectorPool.query(
      `UPDATE bm.outbox_deliveries
          SET locked_at = transaction_timestamp() - interval '2 minutes',
              lease_expires_at = transaction_timestamp() - interval '1 minute'
        WHERE event_id = $1 AND consumer = 'foundation-worker'`,
      [event.outboxEventId]
    );
    const stale = await withWorkerTransaction(workerPool, (client) => client.query<{ settled: boolean }>(
      "SELECT bm.queue_settle_foundation_delivery_success($1, $2) AS settled",
      [event.outboxEventId, firstClaim.lease_token]
    ));
    expect(stale.rows[0]?.settled).toBe(false);
    const second = await withWorkerTransaction(workerPool, (client) => client.query<{ result: {
      status: "claimed"; lease_token: string;
    } }>("SELECT bm.queue_claim_next_foundation_delivery() AS result"));
    const secondClaim = second.rows[0]?.result;
    expect(secondClaim).toMatchObject({ status: "claimed" });
    expect(secondClaim?.lease_token).not.toBe(firstClaim.lease_token);
    const settled = await withWorkerTransaction(workerPool, (client) => client.query<{ settled: boolean }>(
      "SELECT bm.queue_settle_foundation_delivery_success($1, $2) AS settled",
      [event.outboxEventId, secondClaim?.lease_token]
    ));
    expect(settled.rows[0]?.settled).toBe(true);
    expect(await delivery(f, event.outboxEventId)).toMatchObject({ status: "processed", attempt_count: 2 });
  });

  it("quarantines poison work, processes the following valid event, and never reselects terminal work", async () => {
    const f = await fixture();
    const poisonId = randomUUID();
    await withTenantTransaction(pool, f.tenantId, async (client) => {
      await client.query(`INSERT INTO bm.outbox_events
        (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version, event_type, payload)
        VALUES ($1, $2, $3, 'foundation_counter', $4, 1, 'internal.unsupported.v1', '{}')`,
      [f.tenantId, poisonId, f.locationId, randomUUID()]);
      await client.query("INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer) VALUES ($1, $2, 'foundation-worker')",
        [f.tenantId, poisonId]);
    });
    const valid = await executeFoundationCounterCommand(pool, command(f));
    expect(await processOneFoundationDelivery(workerPool)).toMatchObject({ status: "quarantined", eventId: poisonId });
    expect(await processOneFoundationDelivery(workerPool)).toEqual({ status: "processed", eventId: valid.outboxEventId });
    for (let i = 0; i < 3; i += 1) expect(await processOneFoundationDelivery(workerPool)).toEqual({ status: "idle" });
    expect(await delivery(f, poisonId)).toMatchObject({ status: "quarantined", attempt_count: 1, effects: 0, locked_at: null });
    expect((await delivery(f, poisonId)).quarantined_at).not.toBeNull();
    expect(await delivery(f, valid.outboxEventId)).toMatchObject({ status: "processed", effects: 1 });
  });
  it("rolls back partial SQL effects, schedules retries, permits later work and stops at max attempts", async () => {
    const f = await fixture();
    const retry = await executeFoundationCounterCommand(pool, command(f));
    const next = await executeFoundationCounterCommand(pool, command(f));
    const fail: FoundationDeliveryHandler = async (client) => {
      await client.query("SELECT 1 / 0");
    };
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (attempt > 1) await inspectorPool.query(
        "UPDATE bm.outbox_deliveries SET available_at = transaction_timestamp() - interval '1 second' WHERE event_id = $1",
        [retry.outboxEventId]);
      const result = await processOneFoundationDelivery(workerPool, fail);
      expect(result).toMatchObject({ status: attempt < 3 ? "retryable" : "quarantined", eventId: retry.outboxEventId });
      expect(await delivery(f, retry.outboxEventId)).toMatchObject({
        attempt_count: attempt, effects: 0, locked_at: null, retry_seconds: 2 ** (attempt - 1),
        last_error: "division by zero"
      });
      if (attempt === 1) expect(await processOneFoundationDelivery(workerPool))
        .toEqual({ status: "processed", eventId: next.outboxEventId });
      expect(await processOneFoundationDelivery(workerPool)).toEqual({ status: "idle" });
    }
  });
  it("recovers a retryable event and preserves failure evidence and consumer deduplication on replay", async () => {
    const f = await fixture();
    const event = await executeFoundationCounterCommand(pool, command(f));
    await processOneFoundationDelivery(workerPool, async () => { throw new Error("Synthetic transient failure"); });
    await inspectorPool.query(
      "UPDATE bm.outbox_deliveries SET available_at = transaction_timestamp() WHERE event_id = $1", [event.outboxEventId]);
    expect(await processOneFoundationDelivery(workerPool)).toMatchObject({ status: "processed" });
    expect(await delivery(f, event.outboxEventId)).toMatchObject({ effects: 1, last_error: "Synthetic transient failure" });
    // Simulate replay of the same committed event; the effect unique key is authoritative.
    await inspectorPool.query(
      "UPDATE bm.outbox_deliveries SET status = 'pending', processed_at = NULL WHERE event_id = $1", [event.outboxEventId]);
    expect(await processOneFoundationDelivery(workerPool)).toMatchObject({ status: "processed" });
    expect((await delivery(f, event.outboxEventId)).effects).toBe(1);
  });
});

describe("QA-06 actual worker HTTP readiness", () => {
  beforeEach(async () => {
    // Settle this file's currently available synthetic work through real handlers.
    // The owned database excludes delayed retries belonging to other files.
    for (let index = 0; index < 500; index += 1) {
      const results = [
        await processOneFoundationDelivery(workerPool),
        await processOneEvidenceJobEnqueue(workerPool),
        await processOneEvidenceVerificationJobEnqueue(workerPool),
        await processOneEvidenceVerificationWork(workerPool, privateObjectStorage),
        await processOneEvidenceNoopJob(workerPool)
      ];
      if (results.every((result) => result.status === "idle")) break;
      if (index === 499) throw new Error("Synthetic worker queues did not settle within the bounded QA-06 cleanup.");
    }
    // Post-#252 audit CP16 (migration 229): readiness follows quarantined jobs until they are resolved. Earlier tests in
    // this file quarantine jobs on purpose; an operator records them as resolved before these readiness checks.
    await resolveQuarantined("Earlier QA test job, nothing to do");
  });
  async function resolveQuarantined(reason: string) {
    const c = await inspectorPool.connect();
    try {
      await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
      await c.query("SELECT bm.worker_failure_resolve(u.tenant_id, u.kind, u.record_key, 'qa', $1) FROM bm.worker_unresolved_jobs() u", [reason]);
      await c.query("COMMIT");
    } catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
  }

  async function listen(runtime: ReturnType<typeof createWorkerRuntime>) {
    await new Promise<void>((resolve) => runtime.server.listen(0, "127.0.0.1", resolve));
    const address = runtime.server.address();
    if (address === null || typeof address === "string") throw new Error("No worker port");
    return `http://127.0.0.1:${address.port}`;
  }
  it("reports enabled ready and processes a real job", async () => {
    const f = await fixture();
    const event = await executeFoundationCounterCommand(pool, command(f));
    const runtime = createWorkerRuntime(parseWorkerConfig({
      WORKER_ENABLED: "true", WORKER_DATABASE_URL: workerDatabaseUrl,
      WORKER_POLL_INTERVAL_MS: "10", PRIVATE_OBJECT_STORAGE_ROOT: privateObjectStorageRoot
    }));
    try {
      const url = await listen(runtime);
      const ready = await fetch(url + "/ready");
      expect(ready.status).toBe(200);
      expect(await ready.json()).toMatchObject({ status: "ready", processing: "ready" });
      await expect.poll(async () => (await delivery(f, event.outboxEventId)).status).toBe("processed");
    } finally { await runtime.close(); }
  });
  it("reports disabled explicitly and consumes no queued jobs even on direct polling", async () => {
    const f = await fixture();
    const event = await executeFoundationCounterCommand(pool, command(f));
    const runtime = createWorkerRuntime(parseWorkerConfig({
      WORKER_ENABLED: "false", DATABASE_URL: databaseUrl,
      WORKER_POLL_INTERVAL_MS: "10"
    }));
    try {
      const url = await listen(runtime);
      expect((await fetch(url + "/health")).status).toBe(200);
      const ready = await fetch(url + "/ready");
      expect(ready.status).toBe(503);
      expect(await ready.json()).toMatchObject({ status: "disabled", processing: "disabled", database: "not_checked" });
      for (let i = 0; i < 3; i += 1) await runtime.poll();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(await delivery(f, event.outboxEventId)).toMatchObject({ status: "pending", attempt_count: 0, effects: 0 });
    } finally { await runtime.close(); }
  });
  it("keeps a delivery failure visible across successful database readiness checks", async () => {
    const f = await fixture();
    const runtime = createWorkerRuntime(parseWorkerConfig({
      WORKER_ENABLED: "true", WORKER_DATABASE_URL: workerDatabaseUrl,
      WORKER_POLL_INTERVAL_MS: "60000", PRIVATE_OBJECT_STORAGE_ROOT: privateObjectStorageRoot
    }));
    try {
      await withTenantTransaction(pool, f.tenantId, async (client) => {
        const id = randomUUID();
        await client.query(`INSERT INTO bm.outbox_events
          (tenant_id, id, aggregate_type, aggregate_id, aggregate_version, event_type, payload)
          VALUES ($1, $2, 'foundation_counter', $3, 1, 'internal.unsupported.v1', '{}')`, [f.tenantId, id, randomUUID()]);
        await client.query("INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer) VALUES ($1, $2, 'foundation-worker')", [f.tenantId, id]);
      });
      const url = await listen(runtime);
      await runtime.poll();
      await runtime.poll(); // Idle success also must retain delivery failure.
      const ready = await fetch(url + "/ready");
      expect(ready.status).toBe(503);
      expect(await ready.json()).toMatchObject({ database: "ready", processing: "unavailable", lastFailure: "unresolved_jobs:foundation-worker=1" });
      // Post-#252 audit CP16: another job of the same consumer succeeding does not resolve it.
      const other = await executeFoundationCounterCommand(pool, command(f));
      await runtime.poll();
      await expect.poll(async () => (await delivery(f, other.outboxEventId)).status).toBe("processed");
      expect((await fetch(url + "/ready")).status).toBe(503);
      // An operator records it as resolved: ready again.
      await resolveQuarantined("Unsupported synthetic event, nothing to do");
      expect((await fetch(url + "/ready")).status).toBe(200);
    } finally { await runtime.close(); }
  });
  it("closes the pool and cancels automatic retries during an outage", async () => {
    const proxy = await databaseProxy(workerDatabaseUrl);
    const runtime = createWorkerRuntime(parseWorkerConfig({
      WORKER_ENABLED: "true", WORKER_DATABASE_URL: proxy.url,
      WORKER_POLL_INTERVAL_MS: "10", PRIVATE_OBJECT_STORAGE_ROOT: privateObjectStorageRoot
    }));
    let closed = false;
    try {
      const url = await listen(runtime);
      expect((await fetch(url + "/ready")).status).toBe(200);
      expect(proxy.connections).toBeGreaterThan(0);
      proxy.interrupt();
      expect((await fetch(url + "/ready")).status).toBe(503);
      await runtime.close(); closed = true;
      expect(runtime.server.listening).toBe(false);
      await expect.poll(() => proxy.connections).toBe(0);
      const attempts = proxy.blockedConnections;
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await runtime.poll();
      expect(proxy.blockedConnections).toBe(attempts);
    } finally { if (!closed) await runtime.close(); await proxy.close(); }
  });
});
