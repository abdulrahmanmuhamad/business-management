import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, symlink, rm, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { missingRecoveryRows, orderRecoveryTables, recoveryDigest, validateTenantRecoveryExport } from "../../infra/staging/ops/tenant-recovery-plan.mjs";
import { privateRecoveryRoot, recoveryFileState, tenantRecoveryFiles } from "../../infra/staging/ops/tenant-recovery-files.mjs";
import { recoveryProcess } from "../../infra/staging/ops/prepare-online-recovery-source.mjs";
const tenant = randomUUID(), evidence = randomUUID(), key = `tenants/${tenant}/evidence/${evidence}/versions/1/original`;
const value = JSON.stringify({ tenant_id: tenant, amount_minor_units: "900719925474099312345", id: evidence });

test("missing-only comparison preserves PostgreSQL JSON integer bytes and refuses changed history", () => {
  const rows = [{ key: `["${tenant}","${evidence}"]`, value }];
  assert.deepEqual(missingRecoveryRows(rows, []), rows);
  assert.deepEqual(missingRecoveryRows(rows, [...rows, { key: "newer", value: "{}" }]), []);
  assert.throws(() => missingRecoveryRows(rows, [{ ...rows[0], value: value.replace("312345", "312346") }]), /EXISTING_ROW_CONFLICT/u);
  assert.throws(() => missingRecoveryRows([...rows, ...rows], []), /DUPLICATE_PRIMARY_KEY/u);
});
test("FK order keeps native immediate parents first, allows deferred/self cycles, refuses unsupported immediate cycles", () => {
  const table = (name, parents = []) => ({ name, constraints: parents.map(([parentTable, deferred = false]) => ({ type: "f", parentSchema: "bm", parentTable, deferred })) });
  assert.deepEqual(orderRecoveryTables([table("child", [["parent"]]), table("parent")]).map(t => t.name), ["parent", "child"]);
  assert.equal(orderRecoveryTables([table("a", [["b", true], ["a"]]), table("b", [["a", true]])]).length, 2);
  assert.throws(() => orderRecoveryTables([table("a", [["b"]]), table("b", [["a"]])]), /FOREIGN_KEY_CYCLE/u);
});
test("export cannot be changed or turned into a security-table/SQL import", () => {
  const base = { format: "bm-tenant-missing-row-export-v1", tenantId: tenant, source: { format: "bm-authenticated-recovery-source-v1",
    setId: "20261208T120000Z-aaaaaaaaaaaa", sourceSha: "a".repeat(40), publicationSha256: "b".repeat(64), dumpSha256: "c".repeat(64) },
    tables: [{ name: "safe_drop_revisions", rows: [{ key: "1", value }] }] };
  const data = { ...base, sha256: recoveryDigest(base) }; assert.doesNotThrow(() => validateTenantRecoveryExport(data));
  assert.throws(() => validateTenantRecoveryExport({ ...data, tenantId: randomUUID() }), /EXPORT_CHANGED/u);
  for (const name of ["tenant_memberships", "support_grants", "form_drafts", "subscription_accounts", "safe_drop_revisions; DROP SCHEMA bm"]) {
    const changed = { ...base, tables: [{ name, rows: [] }] };
    assert.throws(() => validateTenantRecoveryExport({ ...changed, sha256: recoveryDigest(changed) }), /EXPORT_INVALID/u);
  }
});
test("intake exception history can be restored without restoring old activation policy", () => {
  const base = { format: "bm-tenant-missing-row-export-v1", tenantId: tenant, source: { format: "bm-authenticated-recovery-source-v1",
    setId: "20261208T120000Z-aaaaaaaaaaaa", sourceSha: "a".repeat(40), publicationSha256: "b".repeat(64), dumpSha256: "c".repeat(64) },
    tables: [{ name: "register_intake_exceptions", rows: [] }] };
  assert.doesNotThrow(() => validateTenantRecoveryExport({ ...base, sha256: recoveryDigest(base) }));
  for (const name of ["register_intake_control", "register_intake_allowlist"]) {
    const unsafe = { ...base, tables: [{ name, rows: [] }] };
    assert.throws(() => validateTenantRecoveryExport({ ...unsafe, sha256: recoveryDigest(unsafe) }), /EXPORT_INVALID/u);
  }
});
test("only this tenant's authoritative original file references are recoverable", () => {
  const row = { tenant_id: tenant, storage_provider: "local-private", storage_key: key, byte_size: 22_020_096, checksum_sha256: "a".repeat(64) };
  const data = { tenantId: tenant, tables: [{ name: "document_objects", rows: [{ value: JSON.stringify(row) }] }] };
  assert.equal(tenantRecoveryFiles(data)[0].bytes, "22020096");
  for (const bad of [{ storage_key: key.replace(tenant, randomUUID()) }, { byte_size: 52_428_801 }, { storage_key: "../escape" }]) {
    assert.throws(() => tenantRecoveryFiles({ ...data, tables: [{ name: "document_objects", rows: [{ value: JSON.stringify({ ...row, ...bad }) }] }] }), /FILE_REFERENCE_INVALID/u);
  }
});
test("private roots and canonical reads reject symlinks; file corruption is visible", { skip: process.platform === "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "bm-recovery-files-")); t.after(() => rm(root, { recursive: true, force: true }));
  const privateRoot = join(root, "private"); await mkdir(privateRoot, { mode: 0o700 });
  assert.equal(await privateRecoveryRoot(privateRoot), privateRoot);
  const reference = { key, bytes: "5", sha256: recoveryDigest("hello") };
  assert.equal((await recoveryFileState(privateRoot, reference)).state, "missing");
  await mkdir(dirname(join(privateRoot, key)), { recursive: true, mode: 0o700 }); await writeFile(join(privateRoot, key), "hello");
  assert.equal((await recoveryFileState(privateRoot, reference)).state, "verified");
  await writeFile(join(privateRoot, key), "bad"); assert.equal((await recoveryFileState(privateRoot, reference)).state, "corrupt");
  await rm(join(privateRoot, key)); await symlink(join(root, "elsewhere"), join(privateRoot, key));
  await assert.rejects(recoveryFileState(privateRoot, reference), /UNSAFE_TARGET_FILE/u);
});
test("bounded no-shell recovery subprocess aborts and never accepts partial output", async t => {
  const root = await mkdtemp(join(tmpdir(), "bm-recovery-child-")); t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "bounded");
  await assert.rejects(recoveryProcess(process.execPath, ["-e", "process.stdout.write('x'.repeat(10000))"], { output, maximumBytes: 16 }), /SIZE_LIMIT/u);
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 40); t.after(() => clearTimeout(timer));
  await assert.rejects(recoveryProcess(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { signal: controller.signal, maximumBytes: 16 }));
  const correct = join(root, "correct"); await recoveryProcess(process.execPath, ["-e", "process.stdout.write('exact')"], { output: correct, maximumBytes: 5 });
  assert.equal(await readFile(correct, "utf8"), "exact");
});
test("operator entry point remains held without explicit owner maintenance enablement", () => {
  const output = execFileSync(process.execPath, ["infra/staging/ops/run-selective-recovery.mjs", "apply", "unread-private-profile"], {
    encoding: "utf8", env: { PATH: process.env.PATH, BM_SELECTIVE_RECOVERY_ENABLED: "false" } });
  assert.match(output, /SELECTIVE_RECOVERY_HELD/u);
});
test("ops runtime pins both official age1.2.1 architecture archives and verifies before installation", async () => {
  const source = await readFile("infra/docker/ops.Dockerfile", "utf8");
  assert.match(source, /ARG TARGETARCH/u);
  for (const sha of ["7df45a6cc87d4da11cc03a539a7470c15b1041ab2b396af088fe9990f7c79d50", "57fd79a7ece5fe501f351b9dd51a82fbee1ea8db65a8839db17f5c080245e99f"]) assert.ok(source.includes(sha));
  assert.ok(source.includes("https://github.com/FiloSottile/age/releases/download/v1.2.1/age-v1.2.1-linux-${TARGETARCH}.tar.gz"));
  assert.ok(source.indexOf("sha256sum --check --strict") < source.indexOf("install --mode=0755 /tmp/age/age"));
  assert.ok(source.includes('test "$(age --version)" = v1.2.1'));
  assert.doesNotMatch(source, /apt-get install[^\n]*\bage\b/u);
});
