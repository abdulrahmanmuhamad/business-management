import pg from "pg";
const bootstrap = new URL(process.env.BM_BOOTSTRAP_DATABASE_URL ?? "");
const role = decodeURIComponent(bootstrap.username);
const password = decodeURIComponent(bootstrap.password);
const database = process.env.POSTGRES_DATABASE ?? "";
if (!/^bm_bootstrap_runtime_[0-9]{8}_[a-z0-9]{4,16}$/u.test(role) || password.length < 32) {
  throw new Error("Temporary bootstrap URL must use the reviewed role name and a strong distinct password.");
}
if (!/^laila26_(?:staging|qa_[a-z0-9_]+)$/u.test(database) || bootstrap.hostname !== "postgres" ||
    bootstrap.pathname !== `/${database}` || bootstrap.search || bootstrap.hash) {
  throw new Error("Temporary bootstrap URL must address the reviewed staging database.");
}
for (const name of ["MIGRATION_DATABASE_URL", "DATABASE_URL", "WORKER_DATABASE_URL", "POSTGRES_ADMIN_DATABASE_URL"]) {
  const other = new URL(process.env[name] ?? "");
  if (decodeURIComponent(other.username) === role || decodeURIComponent(other.password) === password) {
    throw new Error("Temporary bootstrap credentials must be distinct from persistent credentials.");
  }
}
const pool = new pg.Pool({ connectionString: process.env.POSTGRES_ADMIN_DATABASE_URL, max: 1 });
try {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role]);
    if (exists.rowCount === 0) {
      const create = await client.query("SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD %L', $1::text, $2::text) AS sql", [role, password]);
      await client.query(create.rows[0].sql);
    } else {
      const alter = await client.query("SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS sql", [role, password]);
      await client.query(alter.rows[0].sql);
    }
    const grant = await client.query("SELECT format('GRANT bm_bootstrap_executor TO %I', $1::text) AS sql", [role]);
    await client.query(grant.rows[0].sql);
    const unsafe = await client.query("SELECT pg_has_role($1,'bm_app','MEMBER') OR pg_has_role($1,'bm_worker','MEMBER') OR pg_has_role($1,'bm_queue_executor','MEMBER') OR pg_has_role($1,'bm_bootstrap_owner','MEMBER') AS unsafe", [role]);
    if (unsafe.rows[0].unsafe) throw new Error("Temporary bootstrap role has unsafe membership.");
    await client.query("COMMIT");
    console.log("Temporary bootstrap login provisioned with executor-only authority.");
  } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
  finally { client.release(); }
} finally { await pool.end(); }
