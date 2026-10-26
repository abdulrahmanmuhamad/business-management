import { randomUUID } from "node:crypto";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { createDatabasePool } from "@bm/database";
import { existsSync } from "node:fs";
import { outageDatabase } from "../support/outage-database.mjs";
import { createOwnedDatabasePool, endOwnedDatabasePool } from "../support/owned-database-pool";
import { cleanupDisposableDatabase, dropDisposableDatabase } from "../support/disposable-database.mjs";

if (existsSync(".env")) process.loadEnvFile(".env");
const admin = createOwnedDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(() => endOwnedDatabasePool(admin));

it("refuses cleanup of the shared test database even if a caller claims ownership", async () => {
  const protectedName = new URL(process.env.TEST_MIGRATION_DATABASE_URL ?? "").pathname.slice(1);
  const lifecycleAdmin = createOwnedDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
  let failure: unknown;
  try {
    await cleanupDisposableDatabase({admin: lifecycleAdmin, name: protectedName, owned: true, closeClients: () => Promise.resolve()});
  } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors).toHaveLength(1);
  expect((failure as AggregateError).errors[0]).toMatchObject({message: "Unsafe disposable database name."});
  expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [protectedName])).rowCount).toBe(1);
});

it("drops only its owned outage database and verifies absence after an assertion failure", async () => {
  const fixture = outageDatabase(process.env, createDatabasePool);
  expect(fixture.name).toMatch(/^bm_outage_[a-f0-9]{32}_test$/u);
  const original = new Error("Synthetic application assertion failure");
  const errors: unknown[] = [];
  try {
    await fixture.setup();
    throw original;
  } catch (error) { errors.push(error); }
  finally {
    onTestFinished(async () => {
      try { await fixture.close(); } catch (error) { errors.push(error); }
      expect(errors).toEqual([original]);
      expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [fixture.name])).rowCount).toBe(0);
      expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=current_database()")).rowCount).toBe(1);
    }, 60_000);
  }
});

it("refuses ownership and leaves an existing database intact after setup failure", async () => {
  const fixture = outageDatabase(process.env, createDatabasePool);
  await admin.query(`CREATE DATABASE "${fixture.name}"`);
  try {
    await expect(fixture.setup()).rejects.toThrow("Generated outage database already exists; refusing ownership.");
    await fixture.close();
    expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [fixture.name])).rowCount).toBe(1);
  } finally { onTestFinished(async () => {
    await dropDisposableDatabase(admin, fixture.name);
    expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [fixture.name])).rowCount).toBe(0);
  }, 60_000); }
});

it("removes its owned database after the migration subprocess fails during setup", async () => {
  const fixture = outageDatabase({...process.env, NODE_OPTIONS: "--bm-invalid-node-option"}, createDatabasePool);
  await expect(fixture.setup()).rejects.toThrow("Outage database migration failed.");
  onTestFinished(async () => {
    await fixture.close();
    expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [fixture.name])).rowCount).toBe(0);
  }, 60_000);
});

it("reports residual clients and retained database separately without terminating the client", async () => {
  const fixture = outageDatabase(process.env, createDatabasePool);
  let client;
  try {
    await fixture.setup();
    client = createOwnedDatabasePool(fixture.environment.OUTAGE_TEST_DATABASE_URL);
    const pid = (await client.query<{pid: number}>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
    let failure: unknown;
    try { await fixture.close(); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(AggregateError);
    const errors = (failure as AggregateError).errors as Error[];
    expect(errors).toHaveLength(2);
    expect(errors[0]?.message).toContain("still has client sessions");
    expect(errors[1]?.message).toBe("Disposable database remains after cleanup.");
    expect((await client.query<{pid: number}>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid).toBe(pid);
    expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [fixture.name])).rowCount).toBe(1);
  } finally {
    if (client) await endOwnedDatabasePool(client);
    onTestFinished(async () => {
      await dropDisposableDatabase(admin, fixture.name);
      expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [fixture.name])).rowCount).toBe(0);
    }, 60_000);
  }
});

it("isolates the 30-second deletion budget from ordinary pool and server queries", async () => {
  const name = `bm_outage_${randomUUID().replaceAll("-", "")}_test`;
  const baseline = (await admin.query("SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock")).rows[0];
  const calls: { text: string; timeout: unknown; scheduled: unknown[] }[] = [];
  let effective: { statement: string; lock: string } | undefined;
  let driverDefault: number | undefined;
  const recording = new Proxy(admin, {
    get(target, property, receiver) {
      if (property !== "connect") {
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, target, args) as unknown : value;
      }
      return async () => {
        const client = await target.connect();
        // A deliberately shorter inherited session budget must not defeat DROP.
        try { await client.query("SET statement_timeout='1s'; SET lock_timeout='2s'"); }
        catch (error) { client.release(true); throw error; }
        return new Proxy(client, {
          get(connection, key, connectionReceiver) {
            if (key !== "query") return Reflect.get(connection, key, connectionReceiver) as unknown;
            return async (...args: unknown[]) => {
              const input = args[0] as string | { text: string; query_timeout?: number };
              const text = typeof input === "string" ? input : input.text;
              if (text.startsWith("DROP DATABASE")) {
                driverDefault = (connection as unknown as { connectionParameters: { query_timeout: number } }).connectionParameters.query_timeout;
                effective = (await connection.query<{ statement: string; lock: string }>(
                  "SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock")).rows[0];
              }
              // Observe the real driver's timer selection without changing time.
              const timer = vi.spyOn(globalThis, "setTimeout");
              try {
                const result = Reflect.apply(connection.query, connection, args) as Promise<unknown>;
                calls.push({ text, timeout: typeof input === "string" ? undefined : input.query_timeout,
                  scheduled: timer.mock.calls.map(call => call[1]) });
                return result;
              } finally { timer.mockRestore(); }
            };
          }
        });
      };
    }
  });
  await admin.query(`CREATE DATABASE "${name}"`);
  onTestFinished(async () => {
    await dropDisposableDatabase(recording, name);
    expect(calls.filter(call => call.text.startsWith("DROP DATABASE"))).toEqual([{ text: `DROP DATABASE "${name}"`, timeout: 30_000, scheduled: [30_000] }]);
    expect(calls.filter(call => !call.text.startsWith("DROP DATABASE")).every(call => call.timeout === undefined && call.scheduled.length === 1 && call.scheduled[0] === 5_000)).toBe(true);
    expect(driverDefault).toBe(5_000);
    expect(admin.options.query_timeout).toBe(5_000);
    expect(effective).toEqual({ statement: "30s", lock: "30s" });
    expect((await admin.query("SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock")).rows[0]).toEqual(baseline);
    expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount).toBe(0);
  }, 60_000);
});

it("propagates genuine deletion errors and still attempts independent cleanup", async () => {
  const fixture = outageDatabase(process.env, createDatabasePool);
  // This error-propagation fixture needs no application schema or connections.
  // Refuse new connections from creation so PostgreSQL background workers cannot
  // race the unchanged zero-backend assertion. Other tests retain live clients.
  await admin.query(`CREATE DATABASE "${fixture.name}" ALLOW_CONNECTIONS false`);
  onTestFinished(async () => {
    const original = new Error("Original assertion before shared cleanup");
    const errors: unknown[] = [original];
    const lifecycle = createOwnedDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
    const faulted = new Proxy(lifecycle, {
      get(target, property, receiver) {
        if (property !== "connect") {
          const value: unknown = Reflect.get(target, property, receiver);
          return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, target, args) as unknown : value;
        }
        return async () => {
          const client = await target.connect();
          try { await client.query("SET default_transaction_read_only=on"); return client; }
          catch (error) { client.release(true); throw error; }
        };
      }
    });
    try {
      try { await cleanupDisposableDatabase({admin: faulted, name: fixture.name, owned: true, closeClients: async () => {}}); }
      catch (error) { errors.push(error); }
      expect(errors[0]).toBe(original);
      expect(errors[1]).toBeInstanceOf(AggregateError);
      expect((errors[1] as AggregateError).errors).toEqual([
        expect.objectContaining({code: "25006"}), expect.objectContaining({message: "Disposable database remains after cleanup."})
      ]);
      expect(lifecycle.ended).toBe(true);
      expect((await admin.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=$1", [fixture.name])).rows[0]).toEqual({count: 0});
      expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [fixture.name])).rowCount).toBe(1);
    } finally {
      try { await dropDisposableDatabase(admin, fixture.name); }
      finally { await fixture.close(); }
    }
    expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [fixture.name])).rowCount).toBe(0);
  }, 60_000);
});
