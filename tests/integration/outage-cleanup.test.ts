import { afterAll, expect, it } from "vitest";
import { createDatabasePool } from "@bm/database";
import { existsSync } from "node:fs";
import { outageDatabase } from "../support/outage-database.mjs";
import { createOwnedDatabasePool, endOwnedDatabasePool } from "../support/owned-database-pool";
import { cleanupDisposableDatabase } from "../support/disposable-database.mjs";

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
    try { await fixture.close(); } catch (error) { errors.push(error); }
  }
  expect(errors).toEqual([original]);
  expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [fixture.name])).rowCount).toBe(0);
  expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=current_database()")).rowCount).toBe(1);
});

it("refuses ownership and leaves an existing database intact after setup failure", async () => {
  const fixture = outageDatabase(process.env, createDatabasePool);
  await admin.query(`CREATE DATABASE "${fixture.name}"`);
  try {
    await expect(fixture.setup()).rejects.toThrow("Generated outage database already exists; refusing ownership.");
    await fixture.close();
    expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [fixture.name])).rowCount).toBe(1);
  } finally { await admin.query(`DROP DATABASE "${fixture.name}"`); }
  expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [fixture.name])).rowCount).toBe(0);
});

it("removes its owned database after the migration subprocess fails during setup", async () => {
  const fixture = outageDatabase({...process.env, NODE_OPTIONS: "--bm-invalid-node-option"}, createDatabasePool);
  await expect(fixture.setup()).rejects.toThrow("Outage database migration failed.");
  await fixture.close();
  expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [fixture.name])).rowCount).toBe(0);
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
    await admin.query(`DROP DATABASE IF EXISTS "${fixture.name}"`);
  }
  expect((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [fixture.name])).rowCount).toBe(0);
});
