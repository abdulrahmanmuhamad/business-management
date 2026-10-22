import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { onTestFinished } from 'vitest';
import { createDatabasePool } from '@bm/database';
import { createOwnedDatabasePool, endOwnedDatabasePool } from './owned-database-pool.js';
import { cleanupDisposableDatabase } from './disposable-database.mjs';
const migrations='packages/database/migrations';
export async function migrationFixture(head = "077_bm025_dashboard_settings.sql") {
  const admin = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
  const name = `mg05_${randomUUID().replaceAll("-", "")}_test`;
  const url = new URL(process.env.TEST_MIGRATION_DATABASE_URL ?? ""); url.pathname = `/${name}`;
  const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? ""); runtimeUrl.pathname = `/${name}`;
  const owner = createOwnedDatabasePool(url.toString()), runtime = createOwnedDatabasePool(runtimeUrl.toString());
  mkdirSync(".local", { recursive: true });
  const directory = mkdtempSync(resolve(".local/bm025-migration-"));
  const scripts = resolve(directory, "packages/database/scripts"), copied = resolve(directory, migrations);
  mkdirSync(scripts, { recursive: true }); mkdirSync(copied, { recursive: true });
  symlinkSync(resolve("packages/database/node_modules"), resolve(directory, "packages/database/node_modules"), "junction");
  for (const file of ["migrate.mjs", "migration-checksum.mjs"]) copyFileSync(resolve("packages/database/scripts", file), resolve(scripts, file));
  for (const file of readdirSync(migrations).filter(n => /^\d{3}_.*\.sql$/u.test(n) && n < head).sort()) copyFileSync(resolve(migrations, file), resolve(copied, file));
  await admin.query(`CREATE DATABASE "${name}"`);
  onTestFinished(async () => {
    try { await cleanupDisposableDatabase({ admin, name, owned: true, closeClients: async () => {
      const closed = await Promise.allSettled([endOwnedDatabasePool(runtime), endOwnedDatabasePool(owner)]);
      const errors = closed.filter(result => result.status === "rejected").map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, "POS migration fixture close failed.");
    } }); } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 60_000);
  const run = () => {
    const result = spawnSync(process.execPath, [resolve(scripts, "migrate.mjs")], { encoding: "utf8", env: { ...process.env, MIGRATION_DATABASE_URL: url.toString() } });
    if (result.error) throw result.error;
    return result;
  };
  const add = (fault = false) => writeFileSync(resolve(copied, head), Buffer.concat([readFileSync(resolve(migrations, head)), Buffer.from(fault ? "\nSELECT 1/0;\n" : "")]));
  const fingerprint = async () => {
    const tables = await owner.query("SELECT schemaname,tablename FROM pg_tables WHERE schemaname IN ('bm','bm_auth','bm_migrations') ORDER BY 1,2");
    const rows: Record<string, unknown> = {};
    for (const table of tables.rows) {
      const relation = `"${String(table.schemaname)}"."${String(table.tablename)}"`;
      rows[relation] = (await owner.query(`SELECT to_jsonb(t) row FROM ${relation} t ORDER BY to_jsonb(t)::text`)).rows;
    }
    return rows;
  };
  return { owner, runtime, run, add, fingerprint };
}
