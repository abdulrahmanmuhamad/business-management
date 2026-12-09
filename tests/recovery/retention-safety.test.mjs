import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupBinding, safeRetentionCandidates } from "../../infra/staging/ops/retention-safety.mjs";

const old = "20261201T000000Z-aaaaaaaaaaaa", newer = "20261202T000000Z-bbbbbbbbbbbb";
const now = Date.parse("2026-12-03T00:00:00Z");
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "bm-retention-safety-")), approvals = join(root, "approvals");
  t.after(() => rm(root, { recursive: true, force: true })); await mkdir(approvals);
  for (const name of [old, newer]) {
    await mkdir(join(root, name));
    for (const file of ["database.dump.age", "manifest.json.age", "private-evidence.tar.gz.age"]) await writeFile(join(root, name, file), `${name}:synthetic:${file}`);
  }
  const attest = async (name, kind, overrides = {}) => {
    const binding = await backupBinding(root, name);
    await writeFile(join(approvals, `${name}.${kind}`), JSON.stringify({ format: "bm-retention-attestation-v1", backup_set: name,
      binding_sha256: binding.sha256, kind, verified_at: "2026-12-02T01:00:00Z", destination_id: "synthetic-offsite-bucket", separate_failure_domain: true,
      isolated_target: true, checks: { sign_in: true, read: true, write: true, worker: true, evidence: true }, approved_by: "synthetic-owner", ...overrides }));
  };
  const approve = async name => { for (const kind of ["offhost-verified", "restore-verified", "owner-approved"]) await attest(name, kind); };
  return { root, approvals, attest, approve, args: { root, approvals, keep: [newer], candidates: [old], now } };
}

test("the only recoverable verified set is retained even with all its deletion approvals", async t => {
  const f = await fixture(t); await f.approve(old);
  assert.deepEqual(await safeRetentionCandidates(f.args), []);
  assert.deepEqual(await safeRetentionCandidates({ ...f.args, keep: [], candidates: [old, newer] }), []);
});
test("deletion requires a newer off-host full-service proof that is retained", async t => {
  const f = await fixture(t); await f.approve(old); await f.approve(newer);
  const result = await safeRetentionCandidates(f.args);
  assert.equal(result.length, 1); assert.equal(result[0].name, old); assert.equal(result[0].retainedSuccessor, newer);
  await f.attest(newer, "restore-verified", { checks: { sign_in: true, read: true, write: true, worker: false, evidence: true } });
  assert.deepEqual(await safeRetentionCandidates(f.args), []);
});
test("old existence markers, stale receipts and a same-host copy do not authorize retention", async t => {
  const f = await fixture(t); await f.approve(old);
  for (const kind of ["offhost-verified", "restore-verified", "owner-approved"]) await writeFile(join(f.approvals, `${newer}.${kind}`), "");
  assert.deepEqual(await safeRetentionCandidates(f.args), []);
  await f.approve(newer); await f.attest(newer, "offhost-verified", { separate_failure_domain: false });
  assert.deepEqual(await safeRetentionCandidates(f.args), []);
  await f.approve(newer); await f.attest(newer, "restore-verified", { verified_at: "2027-01-01T00:00:00Z" });
  assert.deepEqual(await safeRetentionCandidates(f.args), []);
});
test("corrupting either approved set invalidates the content-bound proof", async t => {
  const f = await fixture(t); await f.approve(old); await f.approve(newer);
  await writeFile(join(f.root, newer, "database.dump.age"), "changed same-name backup");
  assert.deepEqual(await safeRetentionCandidates(f.args), []);
  await f.approve(newer); await writeFile(join(f.root, old, "database.dump.age"), "changed candidate");
  assert.deepEqual(await safeRetentionCandidates(f.args), []);
});
test("an approved set cannot witness its own removal; unsafe links cannot bind", async t => {
  const f = await fixture(t); await f.approve(old); await f.approve(newer);
  assert.deepEqual(await safeRetentionCandidates({ ...f.args, keep: [old], candidates: [old, newer] }), []);
  await rm(join(f.root, newer, "database.dump.age"));
  await symlink(join(f.root, old, "database.dump.age"), join(f.root, newer, "database.dump.age"));
  assert.equal(await backupBinding(f.root, newer), null);
  assert.deepEqual(await safeRetentionCandidates(f.args), []);
});
