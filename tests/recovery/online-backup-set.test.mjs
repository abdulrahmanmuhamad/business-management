import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmod, lstat, mkdtemp, mkdir, writeFile, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encryptedArtifactNames, publishSealedSet, verifyPublishedSet, copyVerifiedSet } from "../../infra/staging/ops/online-backup-set.mjs";
const source = "a".repeat(40), id = "20261101T160000Z-aaaaaaaaaaaa", now = Date.parse("2026-11-01T16:00:00.000Z");
const keys = () => generateKeyPairSync("ed25519", { privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
async function fixture({ missing = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "bm-signed-backup-test-"));
  const sealed = join(root, "sealed"), published = join(root, "published"), received = join(root, "received");
  for (const path of [sealed, published, received]) await mkdir(path, { mode: 0o700 });
  for (const name of encryptedArtifactNames.slice(0, missing ? -1 : undefined)) await writeFile(join(sealed, name), "Synthetic sealed-artifact stub for signature protocol test: " + name);
  return { root, sealed, published, received, ...keys(), metadata: { id, source, boundary: new Date(now).toISOString(), configurationSha256: "b".repeat(64), writersPaused: false, producersComplete: true, controlPlaneStable: true } };
}
async function publish(f) { return publishSealedSet({ sealedDirectory: f.sealed, finalRoot: f.published, metadata: f.metadata, signingKey: f.privateKey }); }
const args = f => ({ root: f.published, id, source, publicKey: f.publicKey, nowMs: now, clockUncertaintyMs: 1000 });
test("signed complete set copies exact files and retains original captured boundary", async () => {
  const f = await fixture(); await publish(f);
  const result = await copyVerifiedSet({ sourceRoot: f.published, destinationRoot: f.received, id, source, publicKey: f.publicKey, nowMs: now + 10_000, clockUncertaintyMs: 1000 });
  assert.equal(result.fresh, true); assert.equal(result.ageUpperBoundMs, 11_000); assert.equal(result.envelope.boundary, f.metadata.boundary);
  for (const name of encryptedArtifactNames) assert.deepEqual(await readFile(join(f.received, id, name)), await readFile(join(f.published, id, name)));
  await assert.rejects(copyVerifiedSet({ sourceRoot: f.published, destinationRoot: f.received, id, source, publicKey: f.publicKey, nowMs: now, clockUncertaintyMs: 1000 }), /SET_ALREADY_EXISTS/u);
});
test("missing producer output cannot publish", async () => {
  const f = await fixture({ missing: true }); await assert.rejects(publish(f), /INCOMPLETE_SET/u);
});
test("tampered ciphertext fails even when envelope signature remains intact", async () => {
  const f = await fixture(); await publish(f); await writeFile(join(f.published, id, encryptedArtifactNames[0]), "tampered");
  await assert.rejects(verifyPublishedSet(args(f)), /ARTIFACT_INTEGRITY_FAILED/u);
});
test("wrong pinned key, altered boundary, unapproved source and renamed set are rejected", async () => {
  const f = await fixture(); await publish(f);
  await assert.rejects(verifyPublishedSet({ ...args(f), publicKey: keys().publicKey }), /SIGNATURE_INVALID/u);
  await assert.rejects(verifyPublishedSet({ ...args(f), source: "c".repeat(40) }), /UNAPPROVED_SOURCE/u);
  const newId = id.replace("160000", "160001"); await rename(join(f.published, id), join(f.published, newId));
  await assert.rejects(verifyPublishedSet({ ...args(f), id: newId }), /INVALID_SET_ID/u);
  await rename(join(f.published, newId), join(f.published, id));
  const path = join(f.published, id, "publication.json"); await writeFile(path, (await readFile(path, "utf8")).replace("16:00:00", "16:05:00"));
  await assert.rejects(verifyPublishedSet(args(f)), /SIGNATURE_INVALID/u);
});
test("freshness is unrounded, includes clock uncertainty and cannot reset at copy time", async () => {
  const f = await fixture(); await publish(f);
  assert.equal((await verifyPublishedSet({ ...args(f), nowMs: now + 899_000 })).fresh, true);
  const stale = await verifyPublishedSet({ ...args(f), nowMs: now + 899_001 }); assert.equal(stale.fresh, false); assert.equal(stale.ageUpperBoundMs, 900_001);
  await assert.rejects(verifyPublishedSet({ ...args(f), clockUncertaintyMs: undefined }), /CLOCK_UNCERTAINTY_UNVERIFIED/u);
  await assert.rejects(verifyPublishedSet({ ...args(f), nowMs: now - 2000 }), /FUTURE_BOUNDARY/u);
});
test("writer-paused or incomplete captures cannot be signed as online complete", async () => {
  for (const field of ["writersPaused", "producersComplete", "controlPlaneStable"]) {
    const f = await fixture(); f.metadata[field] = !f.metadata[field]; await assert.rejects(publish(f), /INCOMPLETE_CAPTURE/u);
  }
});
test("explicit Linux reader group persists read-only access for every newly published artifact", { skip: process.platform === "win32" ? "POSIX publication ACL is a Linux deployment boundary" : false }, async () => {
  const f = await fixture(), gid = process.getgid();
  await chmod(f.published, 0o2750);
  await publishSealedSet({ sealedDirectory: f.sealed, finalRoot: f.published, metadata: f.metadata, signingKey: f.privateKey, readOnlyGroupId: gid });
  assert.equal((await lstat(join(f.published, id))).mode & 0o777, 0o750);
  for (const name of [...encryptedArtifactNames, "publication.json", "publication.sig"]) {
    const info = await lstat(join(f.published, id, name));
    assert.equal(info.gid, gid); assert.equal(info.mode & 0o777, 0o640);
    assert.equal(info.mode & 0o022, 0);
  }
});
test("reader group configuration refuses missing setgid boundary and the signing-key group", async () => {
  const f = await fixture();
  await assert.rejects(publishSealedSet({ sealedDirectory: f.sealed, finalRoot: f.published, metadata: f.metadata, signingKey: f.privateKey, readOnlyGroupId: 10001 }), /READ_ONLY_PUBLICATION_GROUP_INVALID/u);
  if (process.platform !== "win32") await assert.rejects(publishSealedSet({ sealedDirectory: f.sealed, finalRoot: f.published, metadata: f.metadata, signingKey: f.privateKey, readOnlyGroupId: process.getgid() }), /READ_ONLY_PUBLICATION_GROUP_INVALID/u);
});
