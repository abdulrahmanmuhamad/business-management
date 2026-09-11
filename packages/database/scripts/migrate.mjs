import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import { migrationChecksums } from "./migration-checksum.mjs";

const repoRoot = resolve(import.meta.dirname, "../../..");
const envFile = resolve(repoRoot, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const databaseUrl = process.env.MIGRATION_DATABASE_URL;
if (databaseUrl === undefined || databaseUrl.length === 0) {
  throw new Error("MIGRATION_DATABASE_URL is required for migrations.");
}

const migrationsDirectory = resolve(import.meta.dirname, "../migrations");
const migrationFiles = (await readdir(migrationsDirectory))
  .filter((file) => /^\d{3}_[a-z0-9_]+\.sql$/u.test(file))
  .sort();

const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
const client = await pool.connect();
try {
  await client.query("SELECT pg_advisory_lock(hashtext('bm:migrations'))");
  await client.query("CREATE SCHEMA IF NOT EXISTS bm_migrations");
  await client.query(`
    CREATE TABLE IF NOT EXISTS bm_migrations.applied (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT transaction_timestamp()
    )
  `);

  for (const name of migrationFiles) {
    const source = await readFile(resolve(migrationsDirectory, name));
    const { checksum, legacyCrlfChecksum } = migrationChecksums(source);
    const existing = await client.query(
      "SELECT checksum FROM bm_migrations.applied WHERE name = $1",
      [name]
    );
    if (existing.rowCount === 1) {
      const recorded = existing.rows[0].checksum;
      if (recorded !== checksum && recorded !== legacyCrlfChecksum) {
        throw new Error(`Applied migration ${name} has changed.`);
      }
      console.log(`unchanged ${name}${recorded !== checksum ? " (legacy CRLF checksum; history preserved)" : ""}`);
      continue;
    }

    await client.query("BEGIN");
    try {
      await client.query(source.toString("utf8"));
      await client.query(
        "INSERT INTO bm_migrations.applied (name, checksum) VALUES ($1, $2)",
        [name, checksum]
      );
      await client.query("COMMIT");
      console.log(`applied ${name}`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
} finally {
  await client.query("SELECT pg_advisory_unlock(hashtext('bm:migrations'))").catch(() => undefined);
  client.release();
  await pool.end();
}
