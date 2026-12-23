import pg from "pg";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createCaptureDeadline } from "./capture-deadline.mjs";
import { captureOffsiteSet } from "./offsite-backup.mjs";

// Runs inside the operations container (compose file offsite.compose.yaml): database and photos, no internet.
const deadline = createCaptureDeadline(), privateEnvironment = await mkdtemp("/tmp/connection-");
let client;
try {
  const url = new URL(process.env.POSTGRES_ADMIN_DATABASE_URL ?? "");
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.username || !url.password || !/^\/[a-z][a-z0-9_]*$/u.test(url.pathname)) throw new Error("INVALID_DATABASE_CONFIGURATION");
  const escape = value => decodeURIComponent(value).replaceAll("\\", "\\\\").replaceAll(":", "\\:"), pgpass = join(privateEnvironment, "pgpass");
  await writeFile(pgpass, [url.hostname, url.port || "5432", "*", escape(url.username), escape(url.password)].join(":") + "\n", { flag: "wx", mode: 0o600 });
  const env = { PATH: process.env.PATH, PGHOST: url.hostname, PGPORT: url.port || "5432", PGDATABASE: url.pathname.slice(1), PGUSER: decodeURIComponent(url.username), PGPASSFILE: pgpass,
    PGCONNECT_TIMEOUT: "5", PGOPTIONS: "-c statement_timeout=180000 -c lock_timeout=5000" };
  const sslmode = url.searchParams.get("sslmode"); if (sslmode) env.PGSSLMODE = sslmode;
  client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000, statement_timeout: 180_000, query_timeout: 185_000 });
  deadline.attachClient(client);
  await client.connect();
  const known = new Set(JSON.parse(await readFile("/runtime/known.json", "utf8")));
  console.log(JSON.stringify(await captureOffsiteSet({ client, known, source: process.env.BM_RELEASE_SHA, recipient: process.env.BACKUP_AGE_RECIPIENT,
    signingKey: await readFile("/run/secrets/offsite-signing-key", "utf8"), configurationRoot: "/recovery-config", evidenceRoot: "/evidence", spoolRoot: "/spool", env, signal: deadline.signal })));
} catch (error) {
  // Our own short codes are safe to show; anything else could repeat a connection detail.
  console.error("OFFSITE_CAPTURE_FAILED: " + (/^[A-Z][A-Z_]+$/u.test(error?.message ?? "") ? error.message : "unexpected error")); process.exitCode = 1;
} finally {
  try { await deadline.close(); } catch { console.error("OFFSITE_CAPTURE_CLEANUP_FAILED"); process.exitCode = 1; }
  await rm(privateEnvironment, { recursive: true, force: true });
}
