import test from "node:test";
import assert from "node:assert/strict";
import { assessRecoveryDrill, verifySelectiveRecovery } from "../../infra/staging/ops/recovery-measurements.mjs";
const at = "2026-12-08T12:10:00.000Z";
const fixture = () => ({ startedAt: at, incidentAt: at, completedAt: "2026-12-08T12:20:00.000Z", boundary: "2026-12-08T12:00:00.000Z", clockUncertaintyMs: 1000,
  synthetic: false, separateServer: true, offhostIntegrityVerified: true,
  checks: Object.fromEntries(["sign_in", "authorized_read", "idempotent_write", "worker_effect", "evidence_reconciliation", "runtime_roles", "optimizer_statistics"]
    .map(name => [name, { passed: true, observedAt: "2026-12-08T12:19:00.000Z", reference: `protected-evidence:${name}` }])) });
test("working-service checks and separate-server offhost evidence gate measured RPO/RTO", () => {
  assert.equal(assessRecoveryDrill(fixture()).measuredTargetsMet, true);
  assert.equal(assessRecoveryDrill({ ...fixture(), synthetic: true }).measuredTargetsMet, false);
  assert.equal(assessRecoveryDrill({ ...fixture(), separateServer: false }).measuredTargetsMet, false);
  const f = fixture(); f.checks.worker_effect.passed = false;
  assert.deepEqual(assessRecoveryDrill(f).missingChecks, ["worker_effect"]);
  assert.equal(assessRecoveryDrill(f).measuredTargetsMet, false);
});
test("recovery point age includes clock uncertainty, and provisioning time counts against RTO", () => {
  assert.equal(assessRecoveryDrill({ ...fixture(), boundary: "2026-12-08T11:55:00.000Z" }).measuredTargetsMet, false);
  assert.equal(assessRecoveryDrill({ ...fixture(), completedAt: "2026-12-08T16:10:00.001Z" }).measuredTargetsMet, false);
  assert.throws(() => assessRecoveryDrill({ ...fixture(), boundary: "2026-12-08T12:11:00.000Z" }), /INVALID_RECOVERY_CLOCK/u);
});
test("selective proof refuses shared identity, schema, missing tenant and unrelated financial changes", () => {
  const a = "11111111-1111-4111-8111-111111111111", b = "22222222-2222-4222-8222-222222222222";
  const before = { format: "bm-selective-recovery-fingerprint-v1", tables: ["bm.entries"], shared: [{ sha256: "same" }], tenants: { [a]: [{ sha256: "old" }], [b]: [{ sha256: "unchanged" }] } };
  const after = structuredClone(before); after.tenants[a][0].sha256 = "repaired";
  assert.equal(verifySelectiveRecovery({ before, after, tenantId: a }).unaffectedTenants, 1);
  after.tenants[b][0].sha256 = "unexpected";
  assert.throws(() => verifySelectiveRecovery({ before, after, tenantId: a }), /CHANGED_OTHER_CUSTOMER/u);
  after.tenants[b][0].sha256 = "unchanged"; after.shared[0].sha256 = "changed shared user";
  assert.throws(() => verifySelectiveRecovery({ before, after, tenantId: a }), /CHANGED_SHARED_SCOPE/u);
  after.shared[0].sha256 = "same"; after.tables.push("bm.unexpected_table");
  assert.throws(() => verifySelectiveRecovery({ before, after, tenantId: a }), /CHANGED_SHARED_SCOPE/u);
  after.tables.pop(); after.tenants = Object.fromEntries(Object.entries(after.tenants).filter(([id]) => id !== b));
  assert.throws(() => verifySelectiveRecovery({ before, after, tenantId: a }), /CHANGED_SHARED_SCOPE/u);
  after.tenants = {};
  assert.throws(() => verifySelectiveRecovery({ before, after, tenantId: a }), /INVALID_SELECTIVE_RECOVERY_PROOF/u);
});
