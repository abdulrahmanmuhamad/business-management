// Real encryption/snapshot/restore rehearsal against a dedicated synthetic cluster.
// Does not establish live off-host custody, sign-in, worker behavior or RPO/RTO.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { generateKeyPairSync, createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { captureEncryptedOnlineSet, encryptedProducer } from "../../infra/staging/ops/online-capture.mjs";
import { receiveOnlineBackup } from "../../infra/staging/ops/receive-online-backup.mjs";
import { captureTenantRecoveryFingerprints, verifySelectiveRecovery } from "../../infra/staging/ops/recovery-measurements.mjs";
import { collectOperationalFacts } from "../../infra/staging/ops/operational-monitor.mjs";
const require = createRequire(new URL("../../packages/database/package.json", import.meta.url));
const { Client } = require("pg");
const url = new URL(process.env.BM_ONLINE_PROBE_DATABASE_URL ?? "");
if (process.env.BM_ONLINE_PROBE_ISOLATED_ACK !== "isolated-synthetic-cluster" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.pathname !== "/postgres" || !/^[a-z][a-z0-9_]*_admin$/u.test(url.username)) throw new Error("ISOLATED_SYNTHETIC_CLUSTER_REQUIRED");
assert.match(execFileSync("pg_dump", ["--version"], { encoding: "utf8" }), /18\.6/u);
assert.match(execFileSync("pg_restore", ["--version"], { encoding: "utf8" }), /18\.6/u);
const admin = new Client({ connectionString: url.toString() }); await admin.connect();
const token = randomUUID().replaceAll("-", ""), sourceDb = `bm_online_${token}_test`, restoredDb = `bm_restore_${token}_test`;
const root = await mkdtemp(join(tmpdir(), "bm-real-online-probe-"));
const clients = []; const created = [];
try {
  assert.equal((await admin.query("SELECT current_setting('server_version_num')='180006' AS correct")).rows[0].correct, true);
  for (const database of [sourceDb, restoredDb]) { await admin.query(`CREATE DATABASE ${database}`); created.push(database); }
  const connect = async name => { const target = new URL(url); target.pathname = `/${name}`; const client = new Client({ connectionString: target.toString() }); await client.connect(); clients.push(client); return client; };
  const client = await connect(sourceDb), writer = await connect(sourceDb), restored = await connect(restoredDb);
  await client.query(`CREATE SCHEMA bm; CREATE SCHEMA bm_migrations;
    CREATE TABLE bm.tenants(id uuid PRIMARY KEY,name text);
    CREATE TABLE bm.canary(tenant_id uuid PRIMARY KEY,value integer);
    CREATE TABLE bm.evidence_object_versions(tenant_id uuid,object_version integer DEFAULT 1,storage_provider text,storage_key text,byte_size bigint,checksum_sha256 text);
    CREATE TABLE bm.document_objects(tenant_id uuid,storage_key text,byte_size bigint,checksum_sha256 text);
    CREATE TABLE bm.customer_export_requests(tenant_id uuid,id uuid,lease_token uuid,state text,attempts integer,artifact_bytes bigint,artifact_sha256 text);
    CREATE TABLE bm.durable_jobs(status text,available_at timestamptz,lease_expires_at timestamptz);
    CREATE TABLE bm.notification_dispatches(status text);
    CREATE TABLE bm.request_traces(recorded_at timestamptz,route text,status integer);
    CREATE FUNCTION bm.worker_unresolved_failures() RETURNS jsonb LANGUAGE sql AS 'SELECT ''{}''::jsonb';
    CREATE TABLE bm_migrations.applied(name text,checksum text);
    INSERT INTO bm_migrations.applied VALUES('245_synthetic.sql',repeat('a',64));`);
  const tenants = [randomUUID(), randomUUID()];
  for (const [index, tenant] of tenants.entries()) { await client.query("INSERT INTO bm.tenants VALUES($1,$2)", [tenant, `synthetic customer ${index}`]); await client.query("INSERT INTO bm.canary VALUES($1,10)", [tenant]); }
  const dirs = Object.fromEntries(["configurationRoot", "evidenceRoot", "publicationRoot", "scratchRoot", "receiver", "restoreEvidence"].map(name => [name, join(root, name)]));
  for (const path of Object.values(dirs)) await mkdir(path, { mode: 0o700 });
  for (const name of ["staging.env", "staging.deployment.env", "release.env", "Caddyfile"]) await writeFile(join(dirs.configurationRoot, name), "SYNTHETIC_CONFIG=true\n", { mode: 0o600 });
  const source = "a".repeat(40), runtimeIdentityFile = join(root, "runtime.json"), identity = join(root, "offline-age-identity");
  await writeFile(runtimeIdentityFile, JSON.stringify({ format: "bm-recovery-runtime-v1", source,
    images: Object.fromEntries(["web", "worker", "ops", "postgres", "caddy"].map(name => [name, `${name}@sha256:${"b".repeat(64)}`])) }));
  execFileSync("age-keygen", ["-o", identity], { stdio: "pipe" });
  const recipient = execFileSync("age-keygen", ["-y", identity], { encoding: "utf8" }).trim();
  const keys = generateKeyPairSync("ed25519", { privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const addObject = async (db, table, tenant, content) => {
    const key = `tenants/${tenant}/evidence/${randomUUID()}/versions/1/original`, data = Buffer.from(content), sha = createHash("sha256").update(data).digest("hex");
    await mkdir(dirname(join(dirs.evidenceRoot, key)), { recursive: true }); await writeFile(join(dirs.evidenceRoot, key), data);
    await db.query(`INSERT INTO bm.${table}(tenant_id,${table === "evidence_object_versions" ? "storage_provider," : ""}storage_key,byte_size,checksum_sha256) VALUES($1,${table === "evidence_object_versions" ? "'local-private'," : ""}$2,$3,$4)`, [tenant, key, data.length, sha]);
    return key;
  };
  const evidenceKey = await addObject(client, "evidence_object_versions", tenants[0], "synthetic original evidence"), documentKey = await addObject(client, "document_objects", tenants[1], "synthetic document original");
  const addExport = async content => {
    const id = randomUUID(), token = randomUUID(), key = `customer-exports/${tenants[0]}/${id}/${token}/bundle.tar.gz`, data = Buffer.from(content);
    await mkdir(dirname(join(dirs.evidenceRoot, key)), { recursive: true }); await writeFile(join(dirs.evidenceRoot, key), data);
    await writer.query("INSERT INTO bm.customer_export_requests VALUES($1,$2,$3,'ready',1,$4,$5)", [tenants[0], id, token, data.length, createHash("sha256").update(data).digest("hex")]);
    return key;
  };
  const exportKey = await addExport("synthetic checksum-bound derived export bundle");
  const monitored = await collectOperationalFacts({ client, evidenceRoot: dirs.evidenceRoot, fetcher: async () => new Response(null, { status: 200 }) });
  assert.equal(monitored.storageWritable, true); assert.equal(monitored.notificationFailures, 0); assert.equal(monitored.queueLagSeconds, 0);
  const pgpass = join(root, "pgpass"), escape = value => decodeURIComponent(value).replaceAll("\\", "\\\\").replaceAll(":", "\\:");
  await writeFile(pgpass, [url.hostname, url.port || "5432", "*", escape(url.username), escape(url.password)].join(":") + "\n", { mode: 0o600 });
  const env = { PATH: process.env.PATH, PGHOST: url.hostname, PGPORT: url.port || "5432", PGUSER: decodeURIComponent(url.username), PGDATABASE: sourceDb, PGPASSFILE: pgpass };
  let concurrentKey, concurrentExportKey;
  const capture = await captureEncryptedOnlineSet({ ...dirs, runtimeIdentityFile, source, recipient, signingKey: keys.privateKey, client, env,
    signal: AbortSignal.timeout(240_000), encrypt: async args => {
      if (args.command === "pg_dump") {
        concurrentKey = await addObject(writer, "evidence_object_versions", tenants[0], "newer write committed while exported snapshot remains open");
        concurrentExportKey = await addExport("newer ready export committed after captured snapshot");
      }
      return encryptedProducer(args);
    } });
  const boundary = JSON.parse(execFileSync("age", ["--decrypt", "--identity", identity, join(dirs.publicationRoot, capture.id, "boundary-facts.json.age")], { encoding: "utf8" }));
  assert.equal(boundary.files.length, 3); assert.deepEqual(boundary.files.map(file => file.key).sort(), [evidenceKey, documentKey, exportKey].sort());
  assert.equal(boundary.files.some(file => file.key === concurrentKey), false);
  assert.equal(boundary.files.some(file => file.key === concurrentExportKey), false);
  assert.equal(boundary.files.find(file => file.key === exportKey).kind, "customer_export");
  assert.equal(boundary.files.find(file => file.key === exportKey).version, "1");
  // Every ciphertext authenticates with the separately held recovery identity.
  for (const file of (await readdir(join(dirs.publicationRoot, capture.id))).filter(name => name.endsWith(".age"))) execFileSync("age", ["--decrypt", "--identity", identity, join(dirs.publicationRoot, capture.id, file)], { maxBuffer: 16_777_216 });
  const readRemote = async command => { const [, id, name] = command.split(" "); return { stream: createReadStream(join(dirs.publicationRoot, id, name)), completed: Promise.resolve() }; };
  const received = await receiveOnlineBackup({ readRemote, destinationRoot: dirs.receiver, id: capture.id, source, publicKey: keys.publicKey, clockUncertaintyMs: 1000 });
  assert.equal(received.integrityVerified, true);
  const dump = join(root, "restore.dump");
  await writeFile(dump, execFileSync("age", ["--decrypt", "--identity", identity, join(dirs.receiver, capture.id, "database.dump.age")], { maxBuffer: 16_777_216 }), { mode: 0o600 });
  execFileSync("pg_restore", ["--exit-on-error", "--no-owner", "--no-privileges", "--dbname", restoredDb, dump], { env, stdio: "pipe" });
  await restored.query("ANALYZE");
  assert.equal((await restored.query("SELECT count(*)::integer AS n FROM bm.evidence_object_versions")).rows[0].n, 1);
  assert.equal((await writer.query("SELECT count(*)::integer AS n FROM bm.evidence_object_versions")).rows[0].n, 2);
  assert.equal((await restored.query("SELECT count(*)::integer AS n FROM bm.customer_export_requests")).rows[0].n, 1);
  const tar = join(root, "evidence.tar.gz");
  await writeFile(tar, execFileSync("age", ["--decrypt", "--identity", identity, join(dirs.receiver, capture.id, "private-evidence.tar.gz.age")], { maxBuffer: 16_777_216 }), { mode: 0o600 });
  execFileSync("tar", ["--extract", "--gzip", "--no-same-owner", "--no-same-permissions", "--file", tar, "--directory", dirs.restoreEvidence]);
  assert.equal((await readFile(join(dirs.restoreEvidence, evidenceKey), "utf8")), "synthetic original evidence");
  assert.equal((await readFile(join(dirs.restoreEvidence, documentKey), "utf8")), "synthetic document original");
  assert.equal((await readFile(join(dirs.restoreEvidence, exportKey), "utf8")), "synthetic checksum-bound derived export bundle");
  const before = await captureTenantRecoveryFingerprints(restored);
  await restored.query("UPDATE bm.canary SET value=11 WHERE tenant_id=$1", [tenants[0]]);
  const after = await captureTenantRecoveryFingerprints(restored);
  assert.equal(verifySelectiveRecovery({ before, after, tenantId: tenants[0] }).unaffectedTenants, 1);
  await restored.query("UPDATE bm.canary SET value=12 WHERE tenant_id=$1", [tenants[1]]);
  const invalid = await captureTenantRecoveryFingerprints(restored);
  assert.throws(() => verifySelectiveRecovery({ before, after: invalid, tenantId: tenants[0] }), /CHANGED_OTHER_CUSTOMER/u);
  console.log("REAL SYNTHETIC PROBE PASSED: PostgreSQL18.6 snapshot with concurrent original+ready-export commits excluded; age authentication9/9; evidence+document originals2/2 and derived ready export1/1; restricted-protocol receive; pg_restore+ANALYZE; selective-repair other-tenant guard. Same host only; no live service/off-host/RPO/RTO claim.");
} finally {
  for (const client of clients) await client.end();
  for (const database of created.reverse()) await admin.query(`DROP DATABASE ${database} WITH(FORCE)`);
  await admin.end(); await rm(root, { recursive: true, force: true });
}
