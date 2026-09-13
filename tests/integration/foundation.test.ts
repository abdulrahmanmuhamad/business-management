import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createDatabasePool,
  createTenantFoundation,
  databaseIsReady,
  executeFoundationCounterCommand,
  processOneFoundationDelivery,
  withTenantTransaction
} from "@bm/database";
import { IdempotencyConflictError, OptimisticConflictError } from "@bm/domain";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (testDatabaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
const testWorkerDatabaseUrl = process.env.TEST_WORKER_DATABASE_URL;
if (testWorkerDatabaseUrl === undefined) throw new Error("TEST_WORKER_DATABASE_URL is required.");
const testMigrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (testMigrationDatabaseUrl === undefined) throw new Error("TEST_MIGRATION_DATABASE_URL is required.");
const pool = createDatabasePool(testDatabaseUrl);
const workerPool = createDatabasePool(testWorkerDatabaseUrl);
const inspectorPool = createDatabasePool(testMigrationDatabaseUrl);

interface Fixture {
  tenantId: string;
  actorId: string;
  legalEntityId: string;
  locationId: string;
}

async function createFixture(label: string): Promise<Fixture> {
  const fixture = {
    tenantId: randomUUID(),
    actorId: randomUUID(),
    legalEntityId: randomUUID(),
    locationId: randomUUID()
  };
  await createTenantFoundation(pool, {
    ...fixture,
    tenantName: `Synthetic ${label} tenant`,
    legalEntityName: `Synthetic ${label} legal entity`,
    locationName: `Synthetic ${label} location`,
    locationType: "gas_station",
    timezone: "America/New_York",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "05:00:00",
    businessDayCutoff: "04:00:00"
  });
  return fixture;
}

let tenantA: Fixture;
let tenantB: Fixture;

beforeAll(async () => {
  expect(await databaseIsReady(pool)).toBe(true);
  tenantA = await createFixture("A");
  tenantB = await createFixture("B");
});

beforeEach(async () => {
  for (let index = 0; index < 500; index += 1) {
    if ((await processOneFoundationDelivery(workerPool)).status === "idle") break;
  }
});

afterAll(async () => {
  await Promise.all([pool.end(), workerPool.end(), inspectorPool.end()]);
});

describe("tenant-scoped foundation", () => {
  it("uses a non-owner, non-BYPASSRLS application role and enables RLS everywhere", async () => {
    const role = await pool.query<{
      rolsuper: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolbypassrls: boolean;
    }>(
      "SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname = 'bm_app'"
    );
    expect(role.rows[0]).toEqual({
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolbypassrls: false
    });

    const tables = await pool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
         JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
        WHERE pg_namespace.nspname = 'bm' AND pg_class.relkind = 'r'
        ORDER BY relname`
    );
    expect(tables.rows.length).toBeGreaterThanOrEqual(13);
    expect(tables.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true);
  });

  it("blocks cross-tenant reads in both directions", async () => {
    const aSeesB = await withTenantTransaction(pool, tenantA.tenantId, (client) =>
      client.query("SELECT id FROM bm.locations WHERE tenant_id = $1", [tenantB.tenantId])
    );
    const bSeesA = await withTenantTransaction(pool, tenantB.tenantId, (client) =>
      client.query("SELECT id FROM bm.locations WHERE tenant_id = $1", [tenantA.tenantId])
    );
    expect(aSeesB.rowCount).toBe(0);
    expect(bSeesA.rowCount).toBe(0);
  });

  it("blocks cross-tenant writes in both directions", async () => {
    const writeOtherTenant = (source: Fixture, target: Fixture) =>
      withTenantTransaction(pool, source.tenantId, (client) =>
        client.query(
          "INSERT INTO bm.legal_entities (tenant_id, id, name) VALUES ($1, $2, $3)",
          [target.tenantId, randomUUID(), "Rejected cross-tenant entity"]
        )
      );
    await expect(writeOtherTenant(tenantA, tenantB)).rejects.toThrow(/row-level security/u);
    await expect(writeOtherTenant(tenantB, tenantA)).rejects.toThrow(/row-level security/u);
  });

  it("fails closed when the tenant context is missing", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE bm_app");
      const rows = await client.query("SELECT id FROM bm.locations");
      expect(rows.rowCount).toBe(0);
      await expect(
        client.query("INSERT INTO bm.tenants (id, name) VALUES ($1, 'Rejected tenant')", [randomUUID()])
      ).rejects.toThrow(/row-level security/u);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("stores location configuration and supports multiple PNC machine identities", async () => {
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      await client.query(
        `INSERT INTO bm.pnc_machines
          (tenant_id, id, location_id, label, active_from)
         VALUES ($1, $2, $3, 'Register 1', transaction_timestamp()),
                ($1, $4, $3, 'Register 2', transaction_timestamp())`,
        [tenantA.tenantId, randomUUID(), tenantA.locationId, randomUUID()]
      );
      const location = await client.query<{
        timezone: string;
        currency: string;
        currency_precision: number;
        pnc_window_cutoff: string;
        business_day_cutoff: string;
      }>(
        `SELECT timezone, currency, currency_precision,
                pnc_window_cutoff::text, business_day_cutoff::text
           FROM bm.locations WHERE id = $1`,
        [tenantA.locationId]
      );
      expect(location.rows[0]).toEqual({
        timezone: "America/New_York",
        currency: "USD",
        currency_precision: 2,
        pnc_window_cutoff: "05:00:00",
        business_day_cutoff: "04:00:00"
      });
      const machines = await client.query("SELECT id FROM bm.pnc_machines WHERE location_id = $1", [
        tenantA.locationId
      ]);
      expect(machines.rowCount).toBe(2);
    });
  });
});

describe("atomic foundation command", () => {
  it("commits state, audit, outbox, delivery, and idempotency once", async () => {
    const fixture = await createFixture("atomic");
    const command = {
      ...fixture,
      counterId: randomUUID(),
      name: "Synthetic atomic counter",
      delta: "7",
      expectedVersion: 0,
      idempotencyKey: randomUUID()
    };
    const [first, replay] = await Promise.all([
      executeFoundationCounterCommand(pool, command),
      executeFoundationCounterCommand(pool, command)
    ]);
    expect(replay).toEqual(first);
    expect(first).toMatchObject({ value: "7", version: 1 });

    await withTenantTransaction(pool, fixture.tenantId, async (client) => {
      const counts = await client.query<{
        counters: string;
        audits: string;
        outbox: string;
        idempotency: string;
      }>(
        `SELECT
           (SELECT count(*) FROM bm.foundation_counters WHERE id = $1)::text AS counters,
           (SELECT count(*) FROM bm.audit_events WHERE record_id = $1)::text AS audits,
           (SELECT count(*) FROM bm.outbox_events WHERE aggregate_id = $1)::text AS outbox,
           (SELECT count(*) FROM bm.idempotency_records WHERE idempotency_key = $2)::text AS idempotency`,
        [command.counterId, command.idempotencyKey]
      );
      expect(counts.rows[0]).toEqual({
        counters: "1",
        audits: "1",
        outbox: "1",
        idempotency: "1"
      });
    });
    expect((await inspectorPool.query<{ count: string }>(
      "SELECT count(*) FROM bm.outbox_deliveries WHERE tenant_id = $1 AND event_id = $2",
      [fixture.tenantId, first.outboxEventId]
    )).rows[0]?.count).toBe("1");

    await expect(
      executeFoundationCounterCommand(pool, { ...command, delta: "8" })
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it("rolls back every side effect when a mutation fails", async () => {
    const fixture = await createFixture("rollback");
    const command = {
      ...fixture,
      locationId: randomUUID(),
      counterId: randomUUID(),
      name: "Synthetic rejected counter",
      delta: "1",
      expectedVersion: 0,
      idempotencyKey: randomUUID()
    };
    await expect(executeFoundationCounterCommand(pool, command)).rejects.toThrow(/foreign key/u);

    await withTenantTransaction(pool, fixture.tenantId, async (client) => {
      for (const table of [
        "foundation_counters",
        "audit_events",
        "outbox_events",
        "idempotency_records"
      ]) {
        const result = await client.query(`SELECT count(*)::int AS count FROM bm.${table}`);
        expect(result.rows[0]?.count).toBe(0);
      }
    });
    expect((await inspectorPool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM bm.outbox_deliveries WHERE tenant_id = $1",
      [fixture.tenantId]
    )).rows[0]?.count).toBe(0);
  });

  it("accepts version N once and rejects a stale version N without extra writes", async () => {
    const fixture = await createFixture("optimistic");
    const counterId = randomUUID();
    const first = await executeFoundationCounterCommand(pool, {
      ...fixture,
      counterId,
      name: "Synthetic versioned counter",
      delta: "3",
      expectedVersion: 0,
      idempotencyKey: randomUUID()
    });
    const second = await executeFoundationCounterCommand(pool, {
      ...fixture,
      counterId,
      name: "Synthetic versioned counter",
      delta: "2",
      expectedVersion: first.version,
      idempotencyKey: randomUUID()
    });
    expect(second).toMatchObject({ value: "5", version: 2 });

    await expect(
      executeFoundationCounterCommand(pool, {
        ...fixture,
        counterId,
        name: "Synthetic versioned counter",
        delta: "9",
        expectedVersion: first.version,
        idempotencyKey: randomUUID()
      })
    ).rejects.toEqual(new OptimisticConflictError(1, 2));

    await withTenantTransaction(pool, fixture.tenantId, async (client) => {
      const state = await client.query<{ value: string; version: number }>(
        "SELECT value::text, version FROM bm.foundation_counters WHERE id = $1",
        [counterId]
      );
      expect(state.rows[0]).toEqual({ value: "5", version: 2 });
      const counts = await client.query<{ audits: number; outbox: number; keys: number }>(
        `SELECT
           (SELECT count(*)::int FROM bm.audit_events WHERE record_id = $1) AS audits,
           (SELECT count(*)::int FROM bm.outbox_events WHERE aggregate_id = $1) AS outbox,
           (SELECT count(*)::int FROM bm.idempotency_records WHERE operation = 'foundation.counter.increment') AS keys`,
        [counterId]
      );
      expect(counts.rows[0]?.audits).toBe(2);
      expect(counts.rows[0]?.outbox).toBe(2);
      expect(counts.rows[0]?.keys).toBe(2);
    });
  });

  it("keeps audit and outbox records immutable", async () => {
    const fixture = await createFixture("immutable");
    const result = await executeFoundationCounterCommand(pool, {
      ...fixture,
      counterId: randomUUID(),
      name: "Synthetic immutable counter",
      delta: "1",
      expectedVersion: 0,
      idempotencyKey: randomUUID()
    });
    await expect(
      withTenantTransaction(pool, fixture.tenantId, (client) =>
        client.query("UPDATE bm.audit_events SET action = 'changed' WHERE id = $1", [result.auditId])
      )
    ).rejects.toThrow(/immutable|permission denied/u);
    await expect(
      withTenantTransaction(pool, fixture.tenantId, (client) =>
        client.query("DELETE FROM bm.outbox_events WHERE id = $1", [result.outboxEventId])
      )
    ).rejects.toThrow(/immutable|permission denied/u);
  });
});

describe("foundation worker", () => {
  it("processes a harmless delivery once and deduplicates its effect", async () => {
    const fixture = await createFixture("worker");
    const event = await executeFoundationCounterCommand(pool, {
      ...fixture,
      counterId: randomUUID(),
      name: "Synthetic worker counter",
      delta: "1",
      expectedVersion: 0,
      idempotencyKey: randomUUID()
    });
    await expect(processOneFoundationDelivery(workerPool)).resolves.toEqual({
      status: "processed",
      eventId: event.outboxEventId
    });
    await expect(processOneFoundationDelivery(workerPool)).resolves.toEqual({ status: "idle" });

    const delivery = await inspectorPool.query<{ status: string; attempt_count: number }>(
      "SELECT status, attempt_count FROM bm.outbox_deliveries WHERE tenant_id = $1 AND event_id = $2",
      [fixture.tenantId, event.outboxEventId]
    );
    expect(delivery.rows[0]).toEqual({ status: "processed", attempt_count: 1 });
    await withTenantTransaction(pool, fixture.tenantId, async (client) => {
      const effect = await client.query("SELECT event_id FROM bm.consumer_effects WHERE event_id = $1", [
        event.outboxEventId
      ]);
      expect(effect.rowCount).toBe(1);
    });
  });

  it("persists a visible failure for an unsupported internal event", async () => {
    const fixture = await createFixture("worker-failure");
    const eventId = randomUUID();
    await withTenantTransaction(pool, fixture.tenantId, async (client) => {
      await client.query(
        `INSERT INTO bm.outbox_events
          (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
           event_type, payload)
         VALUES ($1, $2, $3, 'foundation_counter', $4, 1, 'internal.unsupported.v1', '{}'::jsonb)`,
        [fixture.tenantId, eventId, fixture.locationId, randomUUID()]
      );
      await client.query(
        "INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer) VALUES ($1, $2, 'foundation-worker')",
        [fixture.tenantId, eventId]
      );
    });

    const result = await processOneFoundationDelivery(workerPool);
    expect(result).toMatchObject({ status: "quarantined", eventId });
    expect(result.error).toContain("Unsupported foundation event type");
    const delivery = await inspectorPool.query<{ status: string; last_error: string }>(
      "SELECT status, last_error FROM bm.outbox_deliveries WHERE tenant_id = $1 AND event_id = $2",
      [fixture.tenantId, eventId]
    );
    expect(delivery.rows[0]?.status).toBe("quarantined");
    expect(delivery.rows[0]?.last_error).toContain("Unsupported foundation event type");
  });
});
