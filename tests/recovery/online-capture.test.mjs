import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { captureEncryptedOnlineSet, configurationDigest } from "../../infra/staging/ops/online-capture.mjs";
import { copySnapshotObject } from "../../infra/staging/ops/online-backup-boundary.mjs";
import { verifyPublishedSet } from "../../infra/staging/ops/online-backup-set.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "bm-online-supervisor-")); t.after(() => rm(root, { recursive: true, force: true }));
  const dirs = Object.fromEntries(["configurationRoot", "postgresConfigurationRoot", "evidenceRoot", "publicationRoot", "scratchRoot"].map(name => [name, join(root, name)]));
  for (const path of Object.values(dirs)) await mkdir(path, { mode: 0o700 });
  for (const name of ["staging.env", "staging.deployment.env", "release.env", "Caddyfile"]) await writeFile(join(dirs.configurationRoot, name), "SYNTHETIC_SECRET=not-a-customer-secret\n");
  await writeFile(join(dirs.postgresConfigurationRoot, "postgresql.conf"), "synthetic configuration\n");
  const runtimeIdentityFile = join(root, "runtime.json"), source = "a".repeat(40);
  await writeFile(runtimeIdentityFile, JSON.stringify({ format: "bm-recovery-runtime-v1", source,
    images: Object.fromEntries(["web", "worker", "ops", "postgres", "caddy"].map(name => [name, `${name}@sha256:${"b".repeat(64)}`])) }));
  const keys = generateKeyPairSync("ed25519", { privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const queries = [], producers = [];
  const client = { query: async sql => {
    queries.push(sql);
    return { rows: sql.includes("SELECT DISTINCT path") ? [{ path: "/synthetic/postgresql.conf" }] : sql.includes("pg_read_file") ? [{ content: "synthetic postgres config" }] : sql.includes("clock_timestamp") ? [{ boundary: "2026-12-08T12:00:00.000Z" }] : sql.includes("pg_export_snapshot") ? [{ snapshot: "00000001-00000002-1" }] : sql.includes("bm_migrations") ? [{ name: "245_synthetic.sql", checksum: "c".repeat(64) }] : [] };
  } };
  // Supervisor tests use explicit ciphertext stubs; encryption/pg_dump integration
  // still needs the pinned ops container and an isolated restore/receiver.
  const encrypt = async args => {
    producers.push({ command: args.command, args: args.args, output: args.output });
    const body = Buffer.from("synthetic ciphertext stub " + args.output.split("/").at(-1)); await writeFile(args.output, body, { flag: "wx" });
    return { bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") };
  };
  return { root, queries, producers, ...keys, args: { ...dirs, runtimeIdentityFile, source, recipient: "age1" + "a".repeat(58),
    signingKey: keys.privateKey, client, encrypt, requireTmpfs: false } };
}

test("supervisor requires all nine producers, pins snapshot and signs only stable configuration", async t => {
  const f = await fixture(t), result = await captureEncryptedOnlineSet(f.args);
  assert.equal(result.artifacts, 9); assert.equal(result.offhostVerified, false); assert.equal(result.boundary, "2026-12-08T12:00:00.000Z");
  assert.equal(f.producers.length, 9); assert.deepEqual(f.producers[0].args, ["--format=custom", "--no-password", "--snapshot=00000001-00000002-1"]);
  assert(f.queries.indexOf("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY") < f.queries.indexOf("COMMIT"));
  assert.deepEqual(await readdir(f.args.scratchRoot), []);
  assert.equal((await verifyPublishedSet({ root: f.args.publicationRoot, id: result.id, source: f.args.source, publicKey: f.publicKey,
    nowMs: Date.parse("2026-12-08T12:00:01Z"), clockUncertaintyMs: 1 })).integrityVerified, true);
});
test("failed producer never publishes and rolls back its snapshot", async t => {
  const f = await fixture(t);
  await assert.rejects(captureEncryptedOnlineSet({ ...f.args, encrypt: async () => { throw new Error("synthetic producer refusal"); } }), /synthetic producer refusal/u);
  assert.equal(f.queries.at(-1), "ROLLBACK"); assert.deepEqual(await readdir(f.args.publicationRoot), []); assert.deepEqual(await readdir(f.args.scratchRoot), []);
});
test("configuration changes during capture and expired deadlines cannot publish", async t => {
  const f = await fixture(t);
  const changing = async args => { const receipt = await f.args.encrypt(args); await writeFile(join(f.args.configurationRoot, "staging.env"), "changed config\n"); return receipt; };
  await assert.rejects(captureEncryptedOnlineSet({ ...f.args, encrypt: changing }), /CONTROL_PLANE_CHANGED/u);
  assert.deepEqual(await readdir(f.args.publicationRoot), []);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(captureEncryptedOnlineSet({ ...f.args, signal: controller.signal }), /CAPTURE_DEADLINE_EXCEEDED/u);
  assert.deepEqual(await readdir(f.args.publicationRoot), []);
});
test("unsafe runtime identity and non-tmpfs scratch refuse capture", async t => {
  const f = await fixture(t);
  await assert.rejects(captureEncryptedOnlineSet({ ...f.args, requireTmpfs: true, scratchRoot: process.platform === "linux" ? "/proc" : f.args.scratchRoot }), /PRIVATE_TMPFS_REQUIRED/u);
  await writeFile(f.args.runtimeIdentityFile, JSON.stringify({ format: "bm-recovery-runtime-v1", source: "wrong", images: {} }));
  await assert.rejects(captureEncryptedOnlineSet(f.args), /RUNTIME_IMAGE_IDENTITIES_REQUIRED/u);
  assert.equal(typeof await configurationDigest({ app: f.args.configurationRoot }), "string");
});

test("deadline after an object copy rolls back before the next object and preserves accepted sets", async t => {
  const f = await fixture(t), accepted = await captureEncryptedOnlineSet(f.args);
  const controller = new AbortController(), body = Buffer.from("synthetic snapshot object");
  const items = ["2", "3"].map(n => ({ provider: "local-private", bytes: String(body.length),
    sha256: createHash("sha256").update(body).digest("hex"),
    key: `tenants/11111111-1111-4111-8111-111111111111/evidence/${n.repeat(8)}-${n.repeat(4)}-4${n.repeat(3)}-8${n.repeat(3)}-${n.repeat(12)}/versions/1/original` }));
  for (const item of items) {
    const path = join(f.args.evidenceRoot, item.key);
    await mkdir(dirname(path), { recursive: true }); await writeFile(path, body);
  }
  const query = f.args.client.query;
  f.args.client.query = async sql => sql.startsWith("SELECT provider,key,bytes,sha256") ? { rows: items } : query(sql);
  let copies = 0;
  const copyObject = async (...args) => {
    copies += 1; const copied = await copySnapshotObject(...args); controller.abort(); return copied;
  };
  await assert.rejects(captureEncryptedOnlineSet({ ...f.args, signal: controller.signal, copyObject }), /CAPTURE_DEADLINE_EXCEEDED/u);
  assert.equal(copies, 1); assert.equal(f.queries.at(-1), "ROLLBACK");
  assert.deepEqual(await readdir(f.args.scratchRoot), []);
  assert.deepEqual(await readdir(f.args.publicationRoot), [accepted.id]);
  assert.equal((await verifyPublishedSet({ root: f.args.publicationRoot, id: accepted.id, source: f.args.source, publicKey: f.publicKey,
    nowMs: Date.parse("2026-12-08T12:00:01Z"), clockUncertaintyMs: 1 })).integrityVerified, true);
});
