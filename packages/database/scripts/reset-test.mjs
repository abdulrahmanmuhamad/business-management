import { existsSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";

const repoRoot = resolve(import.meta.dirname, "../../..");
const envFile = resolve(repoRoot, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const databaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (databaseUrl === undefined) throw new Error("TEST_MIGRATION_DATABASE_URL is required.");
const parsed = new URL(databaseUrl);
const databaseName = parsed.pathname.slice(1);
if (!["127.0.0.1", "localhost", "::1"].includes(parsed.hostname) || !databaseName.endsWith("_test")) {
  throw new Error("Refusing to reset a database that is not a loopback-hosted *_test database.");
}

const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
try {
  await pool.query("DROP SCHEMA IF EXISTS bm CASCADE");
  await pool.query("DROP SCHEMA IF EXISTS bm_auth CASCADE");
  await pool.query("DROP SCHEMA IF EXISTS bm_migrations CASCADE");
} finally {
  await pool.end();
}
process.env.MIGRATION_DATABASE_URL = databaseUrl;
await import("./migrate.mjs");
