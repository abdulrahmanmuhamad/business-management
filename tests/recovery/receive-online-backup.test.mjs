import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { encryptedArtifactNames, publishSealedSet } from "../../infra/staging/ops/online-backup-set.mjs";
import { receiveOnlineBackup } from "../../infra/staging/ops/receive-online-backup.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "bm-receiver-test-")); t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, "source"), sealed = join(root, "sealed"), destinationRoot = join(root, "received");
  for (const path of [sourceRoot, sealed, destinationRoot]) await mkdir(path, { mode: 0o700 });
  const source = "a".repeat(40), id = "20261208T120000Z-aaaaaaaaaaaa", now = Date.parse("2026-12-08T12:00:00.000Z");
  const keys = generateKeyPairSync("ed25519", { privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  for (const name of encryptedArtifactNames) await writeFile(join(sealed, name), "synthetic ciphertext transport stub:" + name);
  await publishSealedSet({ sealedDirectory: sealed, finalRoot: sourceRoot, signingKey: keys.privateKey,
    metadata: { id, source, boundary: new Date(now).toISOString(), configurationSha256: "b".repeat(64), writersPaused: false, producersComplete: true, controlPlaneStable: true } });
  const calls = [], readRemote = async command => {
    calls.push(command); const [, set, name] = command.split(" ");
    return { stream: createReadStream(join(sourceRoot, set, name)), completed: Promise.resolve() };
  };
  return { sourceRoot, calls, now, args: { destinationRoot, id, source, publicKey: keys.publicKey, clockUncertaintyMs: 1000, now: () => now + 10_000, readRemote } };
}

test("receiver validates pinned metadata first, complete remote bytes and idempotent retries", async t => {
  const f = await fixture(t), result = await receiveOnlineBackup(f.args);
  assert.equal(result.integrityVerified, true); assert.equal(result.ageUpperBoundMs, 11_000); assert.equal(result.received, true);
  assert.deepEqual(f.calls.slice(0, 2), [`get ${f.args.id} publication.json`, `get ${f.args.id} publication.sig`]);
  assert.equal(f.calls.length, 11);
  assert.deepEqual(await readdir(f.args.destinationRoot), [f.args.id]);
  assert.equal((await receiveOnlineBackup(f.args)).received, false); assert.equal(f.calls.length, 11);
});
test("interrupted transfer never publishes; a later complete cycle can recover", async t => {
  const f = await fixture(t), read = f.args.readRemote;
  await assert.rejects(receiveOnlineBackup({ ...f.args, readRemote: async command => {
    if (command.endsWith(encryptedArtifactNames[0])) return { stream: Readable.from((async function*() { yield Buffer.from("partial"); throw new Error("synthetic disconnect"); })()), completed: Promise.resolve() };
    return read(command);
  } }), /synthetic disconnect/u);
  assert.equal((await readdir(f.args.destinationRoot)).includes(f.args.id), false);
  assert.deepEqual(await readdir(f.args.destinationRoot), []);
  assert.equal((await receiveOnlineBackup(f.args)).integrityVerified, true);
});
test("wrong public key fails before any ciphertext fetch; tampering cannot publish", async t => {
  const f = await fixture(t), wrong = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" } }).publicKey;
  await assert.rejects(receiveOnlineBackup({ ...f.args, publicKey: wrong }), /SIGNATURE_INVALID/u); assert.equal(f.calls.length, 2);
  await writeFile(join(f.sourceRoot, f.args.id, encryptedArtifactNames[0]), "corrupt");
  await assert.rejects(receiveOnlineBackup(f.args), /ARTIFACT_INTEGRITY_FAILED/u);
  assert.equal((await readdir(f.args.destinationRoot)).includes(f.args.id), false);
});
test("a copy cannot refresh an old captured boundary or an unverified clock", async t => {
  const f = await fixture(t);
  const result = await receiveOnlineBackup({ ...f.args, now: () => f.now + 900_001 });
  assert.equal(result.fresh, false); assert.equal(result.ageUpperBoundMs, 901_001);
  await assert.rejects(receiveOnlineBackup({ ...f.args, clockUncertaintyMs: undefined }), /CLOCK_UNCERTAINTY_UNVERIFIED/u);
});
