import pg from "pg";
import { auditRuntimeRoles } from "./audit-runtime-roles.mjs";

const databaseUrl = process.env.MIGRATION_DATABASE_URL;
if (typeof databaseUrl !== "string" || databaseUrl.length < 16) {
  throw new Error("MIGRATION_DATABASE_URL is required.");
}

const grants = [
  "GRANT USAGE ON SCHEMA bm_auth TO bm_web_runtime",
  "GRANT SELECT, INSERT, UPDATE, DELETE ON bm_auth.users, bm_auth.sessions, bm_auth.accounts, bm_auth.verifications, bm_auth.passkeys, bm_auth.rate_limits TO bm_web_runtime",
  "GRANT SELECT, INSERT, UPDATE ON bm_auth.platform_administrators TO bm_web_runtime",
  "GRANT SELECT, INSERT ON bm_auth.security_events TO bm_web_runtime",
  "GRANT USAGE ON SCHEMA bm_migrations TO bm_observer",
  "GRANT SELECT ON bm_migrations.applied TO bm_observer"
];

const expected = [
  ["bm_auth.users", "SELECT,INSERT,UPDATE,DELETE"],
  ["bm_auth.sessions", "SELECT,INSERT,UPDATE,DELETE"],
  ["bm_auth.accounts", "SELECT,INSERT,UPDATE,DELETE"],
  ["bm_auth.verifications", "SELECT,INSERT,UPDATE,DELETE"],
  ["bm_auth.passkeys", "SELECT,INSERT,UPDATE,DELETE"],
  ["bm_auth.rate_limits", "SELECT,INSERT,UPDATE,DELETE"],
  ["bm_auth.platform_administrators", "SELECT,INSERT,UPDATE"],
  ["bm_auth.security_events", "SELECT,INSERT"]
];

const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000 });
const client = await pool.connect();
try {
  await client.query("BEGIN");
  await auditRuntimeRoles(client);
  for (const statement of grants) await client.query(statement);
  const schema = await client.query("SELECT has_schema_privilege('bm_web_runtime', 'bm_auth', 'USAGE') AS allowed");
  if (schema.rows[0]?.allowed !== true) throw new Error("Auth schema grant verification failed.");
  for (const [relation, privileges] of expected) {
    const result = await client.query(
      "SELECT has_table_privilege('bm_web_runtime', $1::text, $2::text) AS allowed",
      [relation, privileges]
    );
    if (result.rows[0]?.allowed !== true) throw new Error("Auth table grant verification failed.");
  }
  const observer = await client.query("SELECT has_table_privilege('bm_observer', 'bm_migrations.applied', 'SELECT') AS can_read, has_table_privilege('bm_observer', 'bm_migrations.applied', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS can_write");
  if (observer.rows[0]?.can_read !== true || observer.rows[0]?.can_write !== false) throw new Error("Observer migration-history boundary verification failed.");
  await client.query("COMMIT");
  console.log("Staging web authentication grants are finalized and verified.");
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  throw error;
} finally {
  client.release();
  await pool.end();
}
