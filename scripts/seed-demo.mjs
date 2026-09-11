import { createRequire } from "node:module";
import { loadEnvironment, requireLocalInfrastructure } from "./environment.mjs";

loadEnvironment();
requireLocalInfrastructure(process.env);
if (process.env.BM_ENV !== "development") throw new Error("Demo seed requires BM_ENV=development.");
const require = createRequire(new URL("../packages/database/package.json", import.meta.url));
const pg = require("pg");
const tenantId = "00000000-0000-4000-8000-000000000006";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 2000 });
const client = await pool.connect();
try {
  await client.query("BEGIN");
  await client.query("SET LOCAL ROLE bm_app");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
  await client.query("INSERT INTO bm.tenants (id, name) VALUES ($1, 'Synthetic local worker tenant') ON CONFLICT (id) DO NOTHING", [tenantId]);
  await client.query("COMMIT");
  console.log(`Synthetic worker tenant available: WORKER_TENANT_ID=${tenantId}`);
  console.log("Set WORKER_ENABLED=true explicitly to enable processing. No business records or jobs were seeded.");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally { client.release(); await pool.end(); }
