import test from "node:test";
import assert from "node:assert/strict";
import { resolveBackupAlertRecipient, backupAlertEvent } from "../../infra/staging/ops/backup-alerts.mjs";
const binding = { ownerUserId: "11111111-1111-4111-8111-111111111111", tenantId: "22222222-2222-4222-8222-222222222222" };
test("only a verified bound owner email may become the recipient; no arbitrary fallback", async () => {
  let parameters;
  const client = { query: async (sql, params) => { assert.match(sql, /email_verified=true/u); assert.match(sql, /m.role='primary_owner'/u); parameters = params; return { rows: [{ email: "owner@example.invalid" }] }; } };
  assert.equal(await resolveBackupAlertRecipient(client, binding), "owner@example.invalid"); assert.deepEqual(parameters, [binding.ownerUserId, binding.tenantId]);
  for (const rows of [[], [{ email: "one@example.invalid" }, { email: "two@example.invalid" }], [{ email: "owner@example.invalid\nBcc:someone@example.invalid" }]]) await assert.rejects(resolveBackupAlertRecipient({ query: async () => ({ rows }) }, binding), /VERIFIED_OWNER_EMAIL_REQUIRED/u);
  await assert.rejects(resolveBackupAlertRecipient(client, { ...binding, ownerUserId: "first owner" }), /OWNER_BINDING_REQUIRED/u);
});
test("alerts preserve exact RPO boundary and contain only technical fields", () => {
  assert.equal(backupAlertEvent({ code: "FRESHNESS", ageUpperBoundMs: 900000 }).criterionFailed, false);
  assert.equal(backupAlertEvent({ code: "FRESHNESS", ageUpperBoundMs: 900001 }).criterionFailed, true);
  assert.equal(backupAlertEvent({ code: "FRESHNESS", ageUpperBoundMs: 600000 }).severity, "warning");
  assert.equal(backupAlertEvent({ code: "ACCESS_LOST" }).severity, "critical");
  assert.throws(() => backupAlertEvent({ code: "FRESHNESS" }), /BACKUP_AGE_REQUIRED/u);
  assert.throws(() => backupAlertEvent({ code: "untrusted customer record" }), /INVALID_BACKUP_ALERT/u);
});
