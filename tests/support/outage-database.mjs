import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { createDatabasePool } from "../../packages/database/dist/index.js";
import { databaseAddress, isLoopback } from "../../scripts/environment.mjs";

// The runner owns this lifecycle before setup starts, including failed migrations.
// Credentials/role memberships are reused; only the database name changes.
export function outageDatabase(environment) {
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
      console.log(`Outage database prepared: ${name}`);
    },
    async close() {
      const errors = [];
      async function attempt(action) { try { await action(); } catch (error) { errors.push(error); } }
      if (owned) {
        await attempt(async () => {
          const sessions = await admin.query("SELECT pid FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [name]);
          if (sessions.rowCount > 0) {
            await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [name]);
          }
        });
        await attempt(() => admin.query(`DROP DATABASE IF EXISTS "${name}"`));
        await attempt(async () => {
          if ((await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount !== 0) {
            throw new Error("Disposable outage database remains after cleanup.");
          }
          console.log(`Outage database removed and absence verified: ${name}`);
        });
      }
      await attempt(() => admin.end());
      if (errors.length > 0) throw new AggregateError(errors, "Outage database cleanup failed.");
    }
  };
}
