import pg from "pg";
const url = process.env.POSTGRES_ADMIN_DATABASE_URL;
if (!url) throw new Error("POSTGRES_ADMIN_DATABASE_URL is required for post-bootstrap verification.");
const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  const result = await pool.query(`SELECT
    (SELECT count(*)::int FROM bm.first_business_bootstrap_records) AS bootstrap_records,
    (SELECT count(*)::int FROM bm.tenants) AS tenants,
    (SELECT count(*)::int FROM bm.legal_entities) AS legal_entities,
    (SELECT count(*)::int FROM bm.locations) AS locations,
    (SELECT count(*)::int FROM bm.tenant_memberships WHERE role = 'primary_owner') AS owners,
    (SELECT count(*)::int FROM bm.outbox_events WHERE event_type = 'business.bootstrap.completed.v1') AS events`);
  const row = result.rows[0];
  if (Object.values(row).some((value) => value !== 1)) throw new Error("First-business bootstrap cardinality is not exactly one.");
  console.log("First-business bootstrap cardinality verified.");
} finally { await pool.end(); }
