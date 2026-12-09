import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectOperationalFacts, operationalAlertCodes, deliverOperationalAlert } from "../../infra/staging/ops/operational-monitor.mjs";

const now = Date.parse("2026-12-08T12:10:00.000Z");
const facts = () => ({ format: "bm-operational-facts-v1", observedAt: new Date(now).toISOString(), webReady: true, workerReady: true,
  queueLagSeconds: 0, staleLeases: 0, unresolved: {}, notificationFailures: 0, authenticationFailures15m: 0, storageUsedFraction: 0.2, storageWritable: true,
  backup: { format: "bm-offhost-receiver-receipt-v1", boundary: "2026-12-08T12:00:00.000Z", verifiedAt: "2026-12-08T12:01:00.000Z", clockUncertaintyMs: 1000, integrityVerified: true, failureDomainEvidenceReference: "synthetic-evidence-reference" } });

test("monitors readiness, queue lag/quarantine, OCR, storage, mail and captured backup age", () => {
  assert.deepEqual(operationalAlertCodes(facts(), now), []);
  const changed = { ...facts(), webReady: false, workerReady: false, queueLagSeconds: 901, staleLeases: 1, unresolved: { "pnc-foundation-worker": 1 },
    notificationFailures: 1, authenticationFailures15m: 1, storageUsedFraction: 0.9, storageWritable: false, backup: null };
  assert.deepEqual(operationalAlertCodes(changed, now), ["WEB_NOT_READY", "WORKER_NOT_READY", "QUEUE_LAG", "STALE_JOB_LEASE", "QUARANTINED_JOBS", "OCR_FAILED",
    "NOTICE_DELIVERY_FAILED_OR_UNKNOWN", "AUTH_PROVIDER_FAILURE", "STORAGE_PRESSURE", "EVIDENCE_STORAGE_NOT_WRITABLE", "OFFHOST_BACKUP_UNVERIFIED"]);
  assert.deepEqual(operationalAlertCodes({ ...facts(), observedAt: new Date(now + 1).toISOString() }, now), ["MONITOR_FACTS_STALE_OR_INVALID"]);
  assert.deepEqual(operationalAlertCodes({ ...facts(), backup: { ...facts().backup, boundary: "2026-12-08T11:55:00.000Z" } }, now), ["OFFHOST_BACKUP_STALE"]);
  assert.deepEqual(operationalAlertCodes({ ...facts(), backup: { ...facts().backup, boundary: "2026-12-08T12:11:00.000Z" } }, now), ["OFFHOST_BACKUP_UNVERIFIED"]);
});

test("external alerts are held by default and never infer a recipient", async () => {
  const result = await deliverOperationalAlert({ facts: { ...facts(), webReady: false }, now,
    client: { query: () => { throw new Error("held alert must not read owner"); } },
    fetcher: () => { throw new Error("held alert must not send"); } });
  assert.equal(result.status, "held");
});

test("authorized technical adapter binds verified owner and keeps uncertain sends idempotent", async () => {
  const calls = [], f = { ...facts(), workerReady: false }, input = { enabled: true, facts: f, now,
    client: { query: async () => ({ rows: [{ email: "synthetic-owner@example.invalid" }] }) },
    ownerBinding: { ownerUserId: "11111111-1111-4111-8111-111111111111", tenantId: "22222222-2222-4222-8222-222222222222" },
    from: "synthetic-monitor@example.invalid", apiKey: "synthetic-nonfunctional-key",
    fetcher: async (url, args) => { calls.push({ url, args }); return new Response(null, { status: 202 }); } };
  assert.equal((await deliverOperationalAlert(input)).status, "provider_accepted");
  await deliverOperationalAlert(input);
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  assert.equal(calls[0].args.headers["idempotency-key"], calls[1].args.headers["idempotency-key"]);
  const body = JSON.parse(calls[0].args.body);
  assert.deepEqual(body.to, ["synthetic-owner@example.invalid"]);
  assert.equal(body.text.includes(input.ownerBinding.tenantId), false);
  assert.equal((await deliverOperationalAlert({ ...input, fetcher: async () => { throw new Error("sensitive provider diagnostic"); } })).status, "failed_or_unknown");
  await assert.rejects(deliverOperationalAlert({ ...input, client: { query: async () => ({ rows: [] }) } }), /VERIFIED_OWNER_EMAIL_REQUIRED/u);
});

test("collector issues fixed read-only aggregates, probes real filesystem and removes only its own canary", async t => {
  const evidenceRoot = await mkdtemp(join(tmpdir(), "bm-monitor-canary-")); t.after(() => rm(evidenceRoot, { recursive: true, force: true }));
  const statements = [], client = { query: async sql => { statements.push(sql); return { rows: sql.includes("worker_unresolved_failures") ? [{ unresolved: {}, lag_seconds: 1, stale_leases: 0 }] : [{ failed: 0 }] }; } };
  const result = await collectOperationalFacts({ client, evidenceRoot, now, fetcher: async () => new Response(null, { status: 200 }) });
  assert.equal(result.storageWritable, true); assert.deepEqual(await readdir(evidenceRoot), []); assert.equal(result.backup, null);
  assert.equal(statements[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"); assert.equal(statements.at(-1), "COMMIT");
  assert.equal(JSON.stringify(result).includes("tenant_id"), false);
});
