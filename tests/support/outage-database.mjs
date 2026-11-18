import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { databaseAddress, isLoopback } from "../../scripts/environment.mjs";
import { cleanupDisposableDatabase } from "./disposable-database.mjs";
import { narrowManagersSql } from "./narrow-managers.mjs";

// The runner owns this lifecycle before setup starts, including failed migrations.
// Credentials/role memberships are reused; only the database name changes.
export function outageDatabase(environment, createDatabasePool) {
  const keys = ["TEST_MIGRATION_DATABASE_URL", "TEST_DATABASE_URL", "TEST_WORKER_DATABASE_URL"];
  const urls = keys.map((key) => databaseAddress(environment[key], key));
  if (urls.some((url) => !isLoopback(url) || !url.pathname.endsWith("_test") ||
      url.host !== urls[0].host || url.pathname !== urls[0].pathname)) {
    throw new Error("Outage database requires matching loopback test credentials.");
  }
  const name = `bm_outage_${randomUUID().replaceAll("-", "")}_test`;
  if (!/^bm_outage_[a-f0-9]{32}_test$/u.test(name) || urls.some((url) => url.pathname === `/${name}`)) {
    throw new Error("Unsafe outage database name.");
  }
  const admin = createDatabasePool(urls[0].toString());
  const dedicated = urls.map((url) => { const copy = new URL(url); copy.pathname = `/${name}`; return copy.toString(); });
  let owned = false;
  return {
    name,
    environment: Object.fromEntries(keys.map((key, index) => [`OUTAGE_${key}`, dedicated[index]])),
    async setup() {
      if ((await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount !== 0) {
        throw new Error("Generated outage database already exists; refusing ownership.");
      }
      owned = true;
      await admin.query(`CREATE DATABASE "${name}"`);
      const migration = spawnSync(process.execPath, [resolve(import.meta.dirname, "../../packages/database/scripts/migrate.mjs")], {
        env: { ...environment, MIGRATION_DATABASE_URL: dedicated[0] },
        stdio: "inherit", timeout: 15_000, windowsHide: true
      });
      if (migration.error !== undefined || migration.status !== 0) throw new Error("Outage database migration failed.");
      // Integration suites only (vitest.integration.config.ts sets the flag): managers start narrow, see narrow-managers.mjs.
      if (environment.BM_TEST_NARROW_MANAGERS === "1") {
        const own = createDatabasePool(dedicated[0]);
        try { await own.query(narrowManagersSql); } finally { await own.end(); }
      }
      console.log(`Outage database prepared: ${name}`);
    },
    async close() {
      // Owned web/worker processes have already exited in the runner.
      await cleanupDisposableDatabase({ admin, name, owned, closeClients: () => Promise.resolve() });
    }
  };
}
