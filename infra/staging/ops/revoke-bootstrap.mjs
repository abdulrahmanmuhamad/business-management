import pg from "pg";
const bootstrap = new URL(process.env.BM_BOOTSTRAP_DATABASE_URL ?? "");
const role = decodeURIComponent(bootstrap.username);
if (!/^bm_bootstrap_runtime_[0-9]{8}_[a-z0-9]{4,16}$/u.test(role)) throw new Error("Unsafe bootstrap role name.");
const pool = new pg.Pool({ connectionString: process.env.POSTGRES_ADMIN_DATABASE_URL, max: 1 });
try {
  const client = await pool.connect();
  try {
    const revoke = await client.query("SELECT format('REVOKE bm_bootstrap_executor FROM %I', $1::text) AS sql", [role]);
    await client.query(revoke.rows[0].sql);
    const disable = await client.query("SELECT format('ALTER ROLE %I NOLOGIN', $1::text) AS sql", [role]);
    await client.query(disable.rows[0].sql);
    await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=$1 AND pid<>pg_backend_pid()", [role]);
    const state = await client.query("SELECT rolcanlogin, pg_has_role($1,'bm_bootstrap_executor','MEMBER') AS member FROM pg_roles WHERE rolname=$1", [role]);
    if (state.rowCount !== 1 || state.rows[0].rolcanlogin || state.rows[0].member) throw new Error("Bootstrap revocation verification failed.");
    console.log("Temporary bootstrap login revoked, disabled, and sessions terminated.");
  } finally { client.release(); }
} finally { await pool.end(); }
