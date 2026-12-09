import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { copySnapshotObject } from "../../infra/staging/ops/online-backup-boundary.mjs";
const key = "tenants/11111111-1111-1111-1111-111111111111/evidence/22222222-2222-2222-2222-222222222222/versions/1/original";
const bytes = Buffer.from("synthetic private backup canary\n");
const item = { key, provider: "local-private", bytes: String(bytes.length), sha256: createHash("sha256").update(bytes).digest("hex") };
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bm-online-backup-test-"));
  const source = join(root, "source"), destination = join(root, "destination");
  await mkdir(dirname(join(source, key)), { recursive: true }); await mkdir(destination);
  await writeFile(join(source, key), bytes); return { root, source, destination };
}
test("copies exact immutable bytes; refuses overwriting an existing object", async () => {
  const f = await fixture(); assert.deepEqual(await copySnapshotObject(f.source, f.destination, item), item);
  assert.deepEqual(await readFile(join(f.destination, key)), bytes);
  await assert.rejects(copySnapshotObject(f.source, f.destination, item), { code: "EEXIST" });
});
test("rejects missing object and hash corruption rather than completing a set", async () => {
  const f = await fixture();
  await assert.rejects(copySnapshotObject(f.source, f.destination, { ...item, key: key.replace("/1/", "/2/") }), { code: "ENOENT" });
  await assert.rejects(copySnapshotObject(f.source, f.destination, { ...item, sha256: "0".repeat(64) }), /OBJECT_INTEGRITY_MISMATCH/u);
});
test("rejects unsafe path, unsupported provider and incorrect size", async () => {
  const f = await fixture();
  for (const bad of [{ key: "../escape" }, { provider: "unknown" }, { bytes: "0" }, { bytes: "52428801" }]) {
    await assert.rejects(copySnapshotObject(f.source, f.destination, { ...item, ...bad }), /INVALID_REFERENCE/u);
  }
  await assert.rejects(copySnapshotObject(f.source, f.destination, { ...item, bytes: "1" }), /OBJECT_SIZE_MISMATCH/u);
});
test("document originals above the evidence-only 20 MiB limit reach checksum validation", async () => {
  const f = await fixture();
  // Migration 148 allows 50 MiB. A supported 21 MiB document reference must
  // reach the real size check rather than being rejected as unsupported.
  await assert.rejects(copySnapshotObject(f.source, f.destination, { ...item, bytes: "22020096" }), /OBJECT_SIZE_MISMATCH/u);
});
test("ready customer exports use a distinct versioned snapshot reference; namespace substitution refuses", async t => {
  const f = await fixture(); t.after(() => rm(f.root, { recursive: true, force: true }));
  const exportKey = "customer-exports/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222/33333333-3333-3333-3333-333333333333/bundle.tar.gz";
  await mkdir(dirname(join(f.source, exportKey)), { recursive: true }); await writeFile(join(f.source, exportKey), bytes);
  const reference = { ...item, key: exportKey, kind: "customer_export", version: "2" };
  assert.deepEqual(await copySnapshotObject(f.source, f.destination, reference), reference);
  assert.deepEqual(await readFile(join(f.destination, exportKey)), bytes);
  for (const bad of [{ kind: "document_original" }, { version: "0" }, { bytes: "2147483649" }]) {
    await assert.rejects(copySnapshotObject(f.source, f.destination, { ...reference, ...bad }), /INVALID_REFERENCE/u);
  }
});
test("rejects a symlinked canonical ancestor", { skip: process.platform === "win32" ? "Linux O_NOFOLLOW/symlink case also executed in pinned ops container" : false }, async () => {
  const f = await fixture(), other = await fixture();
  await symlink(join(other.source, "tenants"), join(f.destination, "tenants"), "dir");
  await assert.rejects(copySnapshotObject(f.source, f.destination, item), /UNSAFE_DESTINATION_DIRECTORY/u);
});
