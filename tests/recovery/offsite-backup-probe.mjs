// Full rehearsal of the off-site backup against a disposable copy of a freshly reset local test database (node scripts/reset-test.mjs), with the real
// pg_dump, pg_restore and age: back up, lose everything, restore, then run the project's own reconciliation.
// Run by hand: BM_OFFSITE_PROBE_DATABASE_URL=postgresql://admin:...@127.0.0.1:55432/bm_test BM_OFFSITE_PROBE_ACK=isolated-synthetic-cluster node tests/recovery/offsite-backup-probe.mjs
// It proves nothing about Backblaze itself, the real server or recovery time.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { captureOffsiteSet, publishOffsiteSet, readStoredObjects, restoreOffsiteSet } from "../../infra/staging/ops/offsite-backup.mjs";
const { Client } = createRequire(new URL("../../packages/database/package.json", import.meta.url))("pg");
const url = new URL(process.env.BM_OFFSITE_PROBE_DATABASE_URL ?? "http://x");
if (process.env.BM_OFFSITE_PROBE_ACK !== "isolated-synthetic-cluster" || !["127.0.0.1", "localhost"].includes(url.hostname) || !url.pathname.endsWith("_test")) throw new Error("ISOLATED_SYNTHETIC_CLUSTER_REQUIRED");
const template = url.pathname.slice(1), token = randomUUID().replaceAll("-", "").slice(0, 12), live = `offsite_live_${token}_test`, back = `offsite_back_${token}_test`;
const to = name => { const target = new URL(url); target.pathname = "/" + name; return target.toString(); };
const env = name => ({ PATH: process.env.PATH, PGHOST: url.hostname, PGPORT: url.port, PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: name });
const admin = new Client({ connectionString: to("postgres") }); await admin.connect();
const root = await mkdtemp(join(tmpdir(), "bm-offsite-probe-")); const open = [];
try {
  await admin.query(`CREATE DATABASE ${live} TEMPLATE ${template}`); await admin.query(`CREATE DATABASE ${back}`);
  const client = new Client({ connectionString: to(live) }); await client.connect(); open.push(client);
  const at = Object.fromEntries(["evidence", "configuration", "spool", "state", "restored"].map(name => [name, join(root, name)])); for (const path of Object.values(at)) await mkdir(path, { mode: 0o700 });
  await writeFile(join(at.configuration, "staging.env"), "SYNTHETIC=true\n");
  const identityFile = join(root, "identity"); execFileSync("age-keygen", ["-o", identityFile], { stdio: "ignore" });
  const recipient = execFileSync("age-keygen", ["-y", identityFile], { encoding: "utf8" }).trim();
  const keys = generateKeyPairSync("ed25519", { privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const tenant = randomUUID(); await client.query("INSERT INTO bm.tenants(id,name) VALUES($1,'Synthetic business')", [tenant]);
  const add = async (count, bytes) => {
    await client.query("BEGIN");
    for (let index = 0; index < count; index++) {
      const id = randomUUID(), key = `tenants/${tenant}/evidence/${id}/versions/1/original`, content = randomBytes(bytes), sha = createHash("sha256").update(content).digest("hex");
      await mkdir(dirname(join(at.evidence, key)), { recursive: true }); await writeFile(join(at.evidence, key), content);
      await client.query("INSERT INTO bm.document_objects(tenant_id,id,storage_key,byte_size,checksum_sha256,media_type) VALUES($1,$2,$3,$4,$5,'application/pdf')", [tenant, id, key, bytes, sha]);
    }
    await client.query("COMMIT");
  };
  const stored = new Map(); let sequence = 0;
  const s3 = { prefix: "laila26",
    putObject: async (key, { body, bytes, sha256 }) => { const versionId = "v" + ++sequence; stored.set(key, [{ versionId, body: Buffer.from(body) }, ...(stored.get(key) ?? [])]); return { key, versionId, bytes, sha256 }; },
    getObject: async (key, versionId) => { const item = stored.get(key)?.find(one => one.versionId === versionId); if (!item) throw new Error("missing"); return new Response(item.body); },
    currentVersion: async key => { const item = stored.get(key)?.[0]; if (!item) throw new Error("missing"); return item.versionId; },
    listVersions: async key => (stored.get(key) ?? []).map(item => item.versionId), listKeys: async folder => [...stored.keys()].filter(key => key.startsWith("laila26/" + folder)) };
  const backUp = async () => {
    const started = performance.now(), taken = await captureOffsiteSet({ client, known: await readStoredObjects(at.state), source: "a".repeat(40), recipient, signingKey: keys.privateKey, configurationRoot: at.configuration, evidenceRoot: at.evidence, spoolRoot: at.spool, env: env(live) });
    const before = [...stored.values()].flat().reduce((sum, item) => sum + item.body.length, 0);
    await publishOffsiteSet({ s3, spoolRoot: at.spool, stateRoot: at.state, publicKey: keys.publicKey });
    const sent = [...stored.values()].flat().reduce((sum, item) => sum + item.body.length, 0) - before;
    console.log(JSON.stringify({ files: taken.files, newFiles: taken.newFiles, sentMB: +(sent / 1e6).toFixed(2), seconds: +((performance.now() - started) / 1000).toFixed(1) }));
  };
  await add(1400, 700_000); await backUp(); await new Promise(done => setTimeout(done, 1100));
  await add(3, 700_000); await backUp();
  const tables = (await client.query("SELECT format('%I.%I',schemaname,tablename) AS name FROM pg_tables WHERE schemaname IN ('bm','bm_auth','bm_migrations') ORDER BY 1")).rows.map(row => row.name);
  const counts = async db => { const out = {}; for (const name of tables) out[name] = (await db.query(`SELECT count(*)::int AS n, coalesce(md5(string_agg(md5(t::text),'' ORDER BY md5(t::text))),'') AS h FROM ${name} t`)).rows[0]; return out; };
  const expected = await counts(client);
  await client.end(); open.length = 0; await admin.query(`DROP DATABASE ${live} WITH (FORCE)`); await rm(at.evidence, { recursive: true }); await rm(at.state, { recursive: true }); await rm(at.spool, { recursive: true });
  const result = await restoreOffsiteSet({ s3, publicKey: keys.publicKey, identityFile, destinationRoot: at.restored });
  execFileSync("pg_restore", ["--exit-on-error", "--no-owner", "--no-privileges", `--dbname=${back}`, join(result.directory, "database.dump")], { env: env(back), stdio: ["ignore", "ignore", "inherit"] });
  const restored = new Client({ connectionString: to(back) }); await restored.connect(); open.push(restored);
  assert.deepEqual(await counts(restored), expected);
  // The operations image keeps this script beside its database driver; here a temporary copy does the same.
  const checker = new URL("../../packages/database/.offsite-probe-reconcile.mjs", import.meta.url).pathname; await copyFile("infra/staging/ops/reconcile-restored-evidence.mjs", checker);
  let reconciled; try { reconciled = execFileSync(process.execPath, [checker, join(result.directory, "evidence")], { env: env(back), encoding: "utf8" }); } finally { await rm(checker, { force: true }); }
  console.log(`${tables.length} tables identical after restore; ${result.files} files. ${reconciled.trim()}`);
} finally {
  for (const client of open) await client.end().catch(() => {});
  for (const name of [live, back]) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); await rm(root, { recursive: true, force: true });
}
