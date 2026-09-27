import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import { migrationChecksums } from "../../../packages/database/scripts/migration-checksum.mjs";

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) throw new Error("MIGRATION_DATABASE_URL is required.");
const directory = resolve("/opt/bm/packages/database/migrations");
const files = (await readdir(directory)).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/u.test(name)).sort();
if (files.at(-1) !== "051_v1_first_business_bootstrap.sql") throw new Error("Expected migration head 051 is not present.");
const expected = new Map();
for (const file of files) expected.set(file, migrationChecksums(await readFile(resolve(directory, file))));
const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  const result = await pool.query("SELECT name, checksum FROM bm_migrations.applied ORDER BY name");
  if (result.rowCount !== expected.size) throw new Error("Migration history is incomplete or contains an unexpected row.");
  for (const row of result.rows) {
    const checksums = expected.get(row.name);
    if (checksums === undefined || (row.checksum !== checksums.checksum && row.checksum !== checksums.legacyCrlfChecksum)) {
      throw new Error(`Migration checksum mismatch: ${row.name}`);
    }
  }
  console.log(`Migration history verified through ${files.at(-1)} (${files.length} migrations).`);
} finally {
  await pool.end();
}
