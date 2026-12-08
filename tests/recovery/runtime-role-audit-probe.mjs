// Repeatable REAL PostgreSQL probe for an otherwise empty, disposable cluster.
// Run before infra/postgres/init/001_local_roles.sql. All changes roll back.
import { createRequire } from "node:module";
import { auditRuntimeRoles } from "../../infra/staging/ops/audit-runtime-roles.mjs";
const require = createRequire(new URL("../../packages/database/package.json", import.meta.url));
const { Client } = require("pg");
const url = new URL(process.env.BM_ROLE_AUDIT_TEST_DATABASE_URL ?? "");
if (process.env.BM_ROLE_AUDIT_ISOLATED_ACK !== "isolated-synthetic-cluster" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.pathname !== "/postgres" || !/^[a-z][a-z0-9_]*_admin$/u.test(url.username)) throw new Error("ISOLATED_SYNTHETIC_CLUSTER_REQUIRED");
const client = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000 });
await client.connect(); let begun = false;
try {
  const guard = await client.query(`SELECT current_setting('server_version_num')='180006' AS version_ok,
    NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname IN ('bm_app','bm_worker','bm_web_runtime','bm_worker_runtime','bm_observer')) AS roles_empty,
    NOT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname IN ('bm','bm_auth','bm_migrations')) AS schemas_empty`);
  if (!Object.values(guard.rows[0]).every(value => value === true)) throw new Error("PROBE_CLUSTER_NOT_EMPTY_OR_PINNED");
  await client.query("BEGIN"); begun = true;
  await client.query(`CREATE ROLE bm_app NOLOGIN; CREATE ROLE bm_worker NOLOGIN;
    CREATE ROLE bm_web_runtime LOGIN NOINHERIT; CREATE ROLE bm_worker_runtime LOGIN NOINHERIT; CREATE ROLE bm_observer LOGIN NOINHERIT;
    GRANT bm_app TO bm_web_runtime; GRANT bm_worker TO bm_worker_runtime;
    CREATE SCHEMA bm; CREATE TABLE bm.canary(tenant_id uuid);
    ALTER TABLE bm.canary ENABLE ROW LEVEL SECURITY; ALTER TABLE bm.canary FORCE ROW LEVEL SECURITY`);
  await auditRuntimeRoles(client);
  let refused = 0;
  for (const sql of ["ALTER ROLE bm_web_runtime BYPASSRLS", "GRANT pg_read_all_data TO bm_app", "ALTER TABLE bm.canary OWNER TO bm_web_runtime", "ALTER TABLE bm.canary NO FORCE ROW LEVEL SECURITY"]) {
    await client.query("SAVEPOINT unsafe_probe"); await client.query(sql);
    try { await auditRuntimeRoles(client); } catch (error) {
      if (!["UNSAFE_RUNTIME_ROLE", "TENANT_TABLE_RLS_UNSAFE"].includes(error.message)) throw error;
      refused += 1;
    }
    await client.query("ROLLBACK TO SAVEPOINT unsafe_probe");
  }
  if (refused !== 4) throw new Error("UNSAFE_RUNTIME_ACCEPTED");
  console.log("PostgreSQL 18.6 role audit probe passed: safe graph and four real unsafe catalog states; all mutations rolled back.");
} finally { if (begun) await client.query("ROLLBACK"); await client.end(); }
