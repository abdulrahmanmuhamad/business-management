import pg from "pg";
import { auditRuntimeRoles } from "./audit-runtime-roles.mjs";

const required = (name) => {
  const value = process.env[name];
  if (typeof value !== "string" || value.length < 16 || /placeholder|change.?me|development/iu.test(value)) {
    throw new Error(`${name} is missing or unsafe.`);
  }
  return value;
};

const adminUrl = required("POSTGRES_ADMIN_DATABASE_URL");
const database = process.env.POSTGRES_DATABASE ?? "";
if (!/^laila26_(?:staging|qa_[a-z0-9_]+)$/u.test(database)) throw new Error("POSTGRES_DATABASE is unsafe.");
const passwords = new Map([
  ["bm_migrator", required("MIGRATION_DATABASE_PASSWORD")],
  ["bm_web_runtime", required("DATABASE_PASSWORD")],
  ["bm_worker_runtime", required("WORKER_DATABASE_PASSWORD")],
  ["bm_observer", required("OBSERVABILITY_DATABASE_PASSWORD")]
]);

const pool = new pg.Pool({ connectionString: adminUrl, max: 1, connectionTimeoutMillis: 5000 });
const client = await pool.connect();
try {
  await client.query("BEGIN");
  for (const role of [
    "bm_app", "bm_worker", "bm_queue_executor", "bm_bootstrap_owner", "bm_bootstrap_executor",
    "bm_runtime", "bm_test_runtime"
  ]) {
    const result = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    if (result.rowCount === 0) {
      await client.query(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`);
    }
  }
  for (const [role, password] of passwords) {
    const result = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    if (result.rowCount === 0) {
      const inheritance = role === "bm_migrator" ? "INHERIT" : "NOINHERIT";
      await client.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE ${inheritance} NOBYPASSRLS`);
    }
    const statement = await client.query("SELECT format('ALTER ROLE %I PASSWORD %L', $1::text, $2::text) AS sql", [role, password]);
    await client.query(statement.rows[0].sql);
  }
  await client.query("ALTER ROLE bm_migrator INHERIT");
  await client.query("GRANT bm_queue_executor, bm_bootstrap_owner TO bm_migrator");
  await client.query("GRANT bm_app TO bm_web_runtime");
  await client.query("GRANT bm_worker TO bm_worker_runtime");
  const databaseSql = await client.query("SELECT format('%I', $1::text) AS identifier", [database]);
  const identifier = databaseSql.rows[0].identifier;
  await client.query(`ALTER DATABASE ${identifier} OWNER TO bm_migrator`);
  await client.query(`REVOKE CONNECT ON DATABASE ${identifier} FROM PUBLIC`);
  await client.query(`GRANT CONNECT ON DATABASE ${identifier} TO bm_migrator, bm_web_runtime, bm_worker_runtime, bm_observer`);
  // Existing unsafe roles are refused transactionally; do not silently demote or
  // revoke operator grants. Initial provisioning precedes tenant-table migrations.
  await auditRuntimeRoles(client, {}, { requireTenantTables: false });
  await client.query("COMMIT");
  console.log("Staging database roles are provisioned.");
} catch {
  await client.query("ROLLBACK").catch(() => undefined);
  console.error("Role provisioning failed without secret detail.");
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}

// Security and performance review M4: query statistics live in the maintenance database "postgres", never in the
// business database, so dumps, restore checks and recovery are unchanged. Skipped (with a note) where the library is
// not preloaded, for example an environment started without the compose flags. A failure here never fails the deploy.
// Read it as the postgres admin; no runtime role is given extra memberships (audit-runtime-roles.mjs forbids that).
if (!process.exitCode) {
  const statsUrl = new URL(adminUrl);
  statsUrl.pathname = "/postgres";
  const stats = new pg.Client({ connectionString: statsUrl.toString(), connectionTimeoutMillis: 5000 });
  try {
    await stats.connect();
    const preload = (await stats.query("SELECT current_setting('shared_preload_libraries') AS value")).rows[0]?.value ?? "";
    if (preload.split(",").map((item) => item.trim()).includes("pg_stat_statements")) {
      await stats.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
      console.log("Query statistics are on (database postgres).");
    } else {
      console.log("Query statistics skipped: pg_stat_statements is not preloaded.");
    }
  } catch {
    console.error("Query statistics setup skipped without secret detail.");
  } finally {
    await stats.end().catch(() => undefined);
  }
}
