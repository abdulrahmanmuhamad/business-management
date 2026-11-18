import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createDatabasePool } from "@bm/database";
import { narrowManagersSql } from "./narrow-managers.mjs";

/**
 * Owner, 17 Nov 2026 (migration 154): a manager now starts with everything the owner has at their stores, and the
 * owner narrows it with the switches on the People page. Most integration suites were written to prove exact,
 * step-by-step delegation for managers. For those, the test database switches every area except Team & access off
 * for each new manager record, before the full-access sync runs - exactly what an owner would do with the switches.
 * Suites that test the new default name their store "[full managers]" and are left alone.
 * This trigger exists only in the integration test database; production and the browser tests never have it.
 */
export default async function setup(): Promise<void> {
  const envFile = resolve(process.cwd(), ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const url = process.env.TEST_MIGRATION_DATABASE_URL;
  if (url === undefined) throw new Error("TEST_MIGRATION_DATABASE_URL is required.");
  const parsed = new URL(url);
  if (!["127.0.0.1", "localhost", "::1"].includes(parsed.hostname) || !parsed.pathname.endsWith("_test")) {
    throw new Error("Refusing to change a database that is not a loopback-hosted *_test database.");
  }
  const pool = createDatabasePool(url);
  try {
    await pool.query(narrowManagersSql);
  } finally { await pool.end(); }
}
