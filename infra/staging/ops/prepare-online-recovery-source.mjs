import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, open, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { verifyPublishedSet } from "./online-backup-set.mjs";
import { recoveryDigest } from "./tenant-recovery-plan.mjs";
import { privateRecoveryRoot } from "./tenant-recovery-files.mjs";
import { validateSnapshotReference } from "./online-backup-boundary.mjs";
const require = createRequire(new URL("../../../packages/database/package.json", import.meta.url));
const { Client } = require("pg");
const policyRoles = ["bm_app", "bm_worker", "bm_queue_executor", "bm_bootstrap_owner", "bm_bootstrap_executor", "bm_runtime", "bm_test_runtime", "bm_worker_runtime", "bm_test_worker_runtime"];

async function preparePolicyRoles(admin, created) {
  // Policy names survive --no-privileges. Restore ONLY their reviewed identities,
  // not globals.sql, passwords, login grants or dangerous flags from a backup.
  for (const name of policyRoles) {
    const existing = (await admin.query("SELECT rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolreplication FROM pg_roles WHERE rolname=$1", [name])).rows[0];
    if (existing) {
      if (Object.values(existing).some(flag => flag === true)) throw new Error("RECOVERY_UNSAFE_EXISTING_POLICY_ROLE");
    } else {
      await admin.query(`CREATE ROLE ${name} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT`); created.push(name);
    }
  }
}

/** No shell, password argument or provider network call. Bounded output is kept
 * only in private scratch. Child stderr is deliberately not copied to logs.
 */
export async function recoveryProcess(command, args, { env, output, maximumBytes = 1_073_741_824, signal } = {}) {
  if (signal?.aborted) throw new Error("RECOVERY_DEADLINE_EXCEEDED");
  const child = spawn(command, args, { env, signal, stdio: ["ignore", "pipe", "ignore"] });
  const completed = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", code => code === 0 ? resolve() : reject(new Error("RECOVERY_CHILD_FAILED"))); });
  // Register the rejection immediately, while consuming the bounded stream.
  const settled = completed.then(() => ({ ok: true }), error => ({ ok: false, error }));
  let handle, bytes = 0; const hash = createHash("sha256"), chunks = [];
  const stop = () => { child.kill("SIGTERM"); const timer = setTimeout(() => child.kill("SIGKILL"), 500); timer.unref(); return timer; };
  let killTimer;
  try {
    if (output) handle = await open(output, "wx", 0o600);
    for await (const chunk of child.stdout) {
      if (signal?.aborted) throw new Error("RECOVERY_DEADLINE_EXCEEDED");
      bytes += chunk.length; if (bytes > maximumBytes) throw new Error("RECOVERY_PROCESS_SIZE_LIMIT");
      hash.update(chunk);
      if (handle) { let offset = 0; while (offset < chunk.length) { const written = await handle.write(chunk, offset); if (!written.bytesWritten) throw new Error("RECOVERY_WRITE_STALLED"); offset += written.bytesWritten; } }
      else if (maximumBytes <= 33_554_432) chunks.push(chunk);
    }
    const result = await settled; if (!result.ok) throw result.error;
    await handle?.sync(); return { bytes, sha256: hash.digest("hex"), buffer: Buffer.concat(chunks) };
  } catch (error) { killTimer = stop(); await settled; throw error; }
  finally { if (killTimer) clearTimeout(killTimer); await handle?.close(); }
}

/** Authenticate/decrypt the exact signed set, restore its dump to a NEW random
 * isolated database, ANALYZE, and extract only checksum-bound canonical original
 * file payloads through tar stdout (never filesystem extraction of archive paths).
 * Callback receives a read-only source, never the live target. Cleanup drops
 * only the database and private scratch created by this invocation.
 */
export async function withAuthenticatedRecoverySource({ receivedRoot, id, source, publicKey, identityFile,
  scratchRoot, adminConnectionString, signal, useSource, requireTmpfs = true }) {
  await privateRecoveryRoot(scratchRoot);
  if (requireTmpfs && (process.platform !== "linux" || Number((await statfs(scratchRoot)).type) !== 0x01021994)) throw new Error("PRIVATE_TMPFS_REQUIRED");
  const verified = await verifyPublishedSet({ root: receivedRoot, id, source, publicKey, clockUncertaintyMs: 0 });
  const adminUrl = new URL(adminConnectionString);
  if (!["postgres:", "postgresql:"].includes(adminUrl.protocol) || adminUrl.pathname !== "/postgres" || !adminUrl.username || adminUrl.search || adminUrl.hash) throw new Error("RECOVERY_ISOLATED_SOURCE_ADMIN_REQUIRED");
  const database = `bm_recovery_${randomUUID().replaceAll("-", "")}_test`, scratch = await mkdtemp(join(scratchRoot, "authenticated-source-"));
  const admin = new Client({ connectionString: adminConnectionString, connectionTimeoutMillis: 5000, statement_timeout: 10_000 });
  let created = false, sourceClient, rolesLocked = false; const createdRoles = [];
  const abortSource = () => { void sourceClient?.end().catch(() => undefined); };
  try {
    await admin.connect();
    if ((await admin.query("SELECT current_setting('server_version_num') AS version")).rows[0].version !== "180006") throw new Error("RECOVERY_POSTGRES_18_6_REQUIRED");
    const env = { PATH: process.env.PATH, PGHOST: adminUrl.hostname, PGPORT: adminUrl.port || "5432", PGDATABASE: database,
      PGUSER: decodeURIComponent(adminUrl.username), PGCONNECT_TIMEOUT: "5", PGOPTIONS: "-c statement_timeout=120000 -c lock_timeout=5000" };
    const escaped = value => decodeURIComponent(value).replaceAll("\\", "\\\\").replaceAll(":", "\\:");
    const pgpass = join(scratch, "pgpass");
    await writeFile(pgpass, [adminUrl.hostname, adminUrl.port || "5432", "*", escaped(adminUrl.username), escaped(adminUrl.password)].join(":") + "\n", { flag: "wx", mode: 0o600 }); env.PGPASSFILE = pgpass;
    for (const command of ["pg_restore", "age"]) {
      const version = (await recoveryProcess(command, ["--version"], { env, signal, maximumBytes: 4096 })).buffer.toString("utf8");
      if (command === "pg_restore" ? !/PostgreSQL\) 18\.6\b/u.test(version) : !/\bv?1\.2\.1\b/u.test(version)) throw new Error("RECOVERY_PINNED_TOOLS_REQUIRED");
    }
    const set = join(receivedRoot, id), dump = join(scratch, "database.dump"), archive = join(scratch, "private-evidence.tar.gz"), boundaryPath = join(scratch, "boundary.json");
    const decrypt = (name, output, maximumBytes) => recoveryProcess("age", ["--decrypt", "--identity", identityFile, join(set, name)], { env, signal, output, maximumBytes });
    const dumped = await decrypt("database.dump.age", dump, 1_073_741_824);
    await decrypt("private-evidence.tar.gz.age", archive, 1_073_741_824);
    await decrypt("boundary-facts.json.age", boundaryPath, 33_554_432);
    const boundary = JSON.parse(await readFile(boundaryPath, "utf8"));
    const authenticatedDump = verified.envelope.artifacts.find(artifact => artifact.name === "database.dump.age");
    if (boundary.format !== "bm-online-boundary-v1" || !Array.isArray(boundary.files) || boundary.files.length > 100_000 ||
        boundary.database?.sha256 !== authenticatedDump.sha256 || boundary.database?.bytes !== authenticatedDump.bytes) throw new Error("RECOVERY_BOUNDARY_DUMP_MISMATCH");
    await admin.query("SELECT pg_advisory_lock(hashtextextended('bm:isolated-recovery-policy-roles',0))"); rolesLocked = true;
    await preparePolicyRoles(admin, createdRoles);
    await admin.query(`CREATE DATABASE ${database} TEMPLATE template0`); created = true;
    await recoveryProcess("pg_restore", ["--exit-on-error", "--no-owner", "--no-privileges", "--dbname", database, dump], { env, signal, maximumBytes: 65_536 });
    const url = new URL(adminConnectionString); url.pathname = `/${database}`;
    sourceClient = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000, statement_timeout: 120_000 });
    signal?.addEventListener("abort", abortSource, { once: true });
    if (signal?.aborted) throw new Error("RECOVERY_DEADLINE_EXCEEDED");
    await sourceClient.connect();
    await sourceClient.query("ANALYZE"); await admin.query(`ALTER DATABASE ${database} SET default_transaction_read_only=on`);
    await sourceClient.query("SET default_transaction_read_only=on");
    const evidenceRoot = join(scratch, "evidence"); await mkdir(evidenceRoot, { mode: 0o700 }); const keys = new Set();
    for (const file of boundary.files) {
      if (signal?.aborted) throw new Error("RECOVERY_DEADLINE_EXCEEDED");
      validateSnapshotReference(file);
      if (keys.has(file.key)) throw new Error("RECOVERY_BOUNDARY_FILE_INVALID");
      keys.add(file.key); const output = join(evidenceRoot, file.key); await mkdir(dirname(output), { recursive: true, mode: 0o700 });
      const result = await recoveryProcess("tar", ["--extract", "--to-stdout", "--gzip", "--file", archive, "--", `./${file.key}`], { env, signal, output, maximumBytes: Number(file.bytes) });
      if (String(result.bytes) !== file.bytes || result.sha256 !== file.sha256) throw new Error("RECOVERY_BOUNDARY_FILE_INTEGRITY");
    }
    // The source receipt can only be produced after authentic decryption,
    // exact dump restore and original-payload reconciliation in this call.
    const provenance = { format: "bm-authenticated-recovery-source-v1", setId: id, sourceSha: source,
      publicationSha256: recoveryDigest(await readFile(join(set, "publication.json"))), dumpSha256: dumped.sha256 };
    return await useSource({ client: sourceClient, evidenceRoot, provenance, database, boundary: verified.envelope.boundary });
  } finally {
    signal?.removeEventListener("abort", abortSource);
    try { await sourceClient?.end(); }
    finally { try {
      if (created) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
      for (const name of createdRoles.toReversed()) await admin.query(`DROP ROLE ${name}`);
      if (rolesLocked) await admin.query("SELECT pg_advisory_unlock(hashtextextended('bm:isolated-recovery-policy-roles',0))");
    } finally { try { await admin.end(); } finally { await rm(scratch, { recursive: true, force: true }); } } }
  }
}
