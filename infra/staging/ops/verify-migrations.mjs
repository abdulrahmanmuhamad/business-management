import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import { migrationChecksums } from "../../../packages/database/scripts/migration-checksum.mjs";
import { auditRuntimeRoles } from "./audit-runtime-roles.mjs";
import { sourceMigrationInventory } from "./source-migration-head.mjs";

const url = process.env.OBSERVABILITY_DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL;
if (!url) throw new Error("OBSERVABILITY_DATABASE_URL is required.");
const directory = resolve("/opt/bm/packages/database/migrations");
const files = (await readdir(directory)).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/u.test(name)).sort();
const declaredHead = process.env.BM_MIGRATION_HEAD ?? sourceMigrationInventory().head;
if (files.at(-1) !== declaredHead) throw new Error("Declared migration head is not present.");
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
  const privileges = await pool.query("SELECT has_table_privilege(current_user, 'bm_migrations.applied', 'SELECT') AS can_read, has_table_privilege(current_user, 'bm_migrations.applied', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS can_write");
  if (process.env.OBSERVABILITY_DATABASE_URL && (privileges.rows[0]?.can_read !== true || privileges.rows[0]?.can_write !== false)) throw new Error("Migration observer role is not read-only.");
  const audit = await auditRuntimeRoles(pool);
  console.log(`Migration history verified read-only through ${files.at(-1)} (${files.length} migrations).`);
  console.log(`Runtime role safety and FORCE RLS verified read-only (${audit.tenantTablesChecked} tenant tables).`);
} finally {
  await pool.end();
}
