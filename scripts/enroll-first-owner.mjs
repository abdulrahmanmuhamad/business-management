import { createRequire } from "node:module";

const requireDatabasePackage = createRequire(new URL("../packages/database/package.json", import.meta.url));
const pg = requireDatabasePackage("pg");

const databaseUrl = process.env.BM_BOOTSTRAP_DATABASE_URL ?? "";
const email = process.env.BM_FIRST_OWNER_EMAIL ?? "";
const fail = (code, message) => {
  process.stderr.write(`${JSON.stringify({ status: "failed", code, message })}\n`);
  process.exitCode = 1;
};

if (databaseUrl.length === 0) {
  fail("BMENROLL_CONFIG", "BM_BOOTSTRAP_DATABASE_URL is required for first-owner enrollment.");
} else if (email.length === 0) {
  fail("BMENROLL_CONFIG", "BM_FIRST_OWNER_EMAIL is required for first-owner enrollment.");
} else {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 3000, query_timeout: 5000 });
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE bm_bootstrap_executor");
      await client.query("SELECT bm.enroll_first_owner($1::text)", [email]);
      await client.query("COMMIT");
      process.stdout.write("First-owner enrollment completed.\n");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    const code = error && typeof error === "object" && typeof error.code === "string" && /^[A-Z0-9]{2,12}$/.test(error.code)
      ? error.code : "BMENROLL_FAILED";
    fail(code, "First-owner enrollment failed.");
  } finally {
    await pool.end().catch(() => undefined);
  }
}
