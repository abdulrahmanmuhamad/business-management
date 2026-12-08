import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readFile, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { resolveBackupAlertRecipient } from "./backup-alerts.mjs";

/** Fixed technical aggregates only: no tenant labels, job payloads, addresses,
 * financial values or evidence keys are returned to an operator or provider.
 */
export async function probeOperationalReadiness(fetcher = fetch) {
  const probe = async url => { try { return (await fetcher(url, { signal: AbortSignal.timeout(5000), redirect: "error" })).ok; } catch { return false; } };
  const [webReady, workerReady] = await Promise.all([probe("http://web:3000/api/ready"), probe("http://worker:3001/ready")]);
  return { webReady, workerReady };
}

export async function collectOperationalFacts({ client, fetcher = fetch, evidenceRoot, backupReceiptFile, now = Date.now(), readiness }) {
  const { webReady, workerReady } = readiness ?? await probeOperationalReadiness(fetcher);
  let jobs, notifications, authentication;
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL row_security=off");
    jobs = (await client.query("SELECT bm.worker_unresolved_failures() AS unresolved, COALESCE(extract(epoch FROM clock_timestamp()-min(available_at) FILTER(WHERE status IN ('pending','retryable') AND available_at<=clock_timestamp())),0)::float8 AS lag_seconds, count(*) FILTER(WHERE status='running' AND lease_expires_at<=clock_timestamp())::integer AS stale_leases FROM bm.durable_jobs WHERE status IN ('pending','retryable','running')")).rows[0];
    notifications = (await client.query("SELECT count(*)::integer AS failed FROM bm.notification_dispatches WHERE status IN ('unknown','failed')")).rows[0];
    authentication = (await client.query("SELECT count(*)::integer AS failed FROM bm.request_traces WHERE recorded_at>clock_timestamp()-interval '15 minutes' AND route LIKE '/api/auth/%' AND status>=500")).rows[0];
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  const storage = await statfs(evidenceRoot, { bigint: true });
  const rootInfo = await lstat(evidenceRoot);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("UNSAFE_EVIDENCE_PROBE_ROOT");
  const total = storage.blocks * storage.bsize, available = storage.bavail * storage.bsize;
  let storageWritable = false; const path = join(evidenceRoot, ".health-" + randomUUID()); let handle;
  try {
    handle = await open(path, "wx", 0o600); await handle.writeFile("technical-health-probe\n"); await handle.sync();
    storageWritable = (await readFile(path, "utf8")) === "technical-health-probe\n";
  } catch { storageWritable = false; }
  finally { await handle?.close(); if (handle) await unlink(path); }
  let backup = null;
  if (backupReceiptFile) {
    try {
      const info = await lstat(backupReceiptFile);
      if (info.isFile() && !info.isSymbolicLink() && info.size < 16_384) backup = JSON.parse(await readFile(backupReceiptFile, "utf8"));
    } catch { backup = null; }
  }
  return { format: "bm-operational-facts-v1", observedAt: new Date(now).toISOString(), webReady, workerReady,
    queueLagSeconds: jobs.lag_seconds, staleLeases: jobs.stale_leases, unresolved: jobs.unresolved,
    notificationFailures: notifications.failed, authenticationFailures15m: authentication.failed,
    storageUsedFraction: total > 0 ? Number((total - available) * 10_000n / total) / 10_000 : null, storageWritable, backup };
}

export function operationalAlertCodes(facts, now = Date.now()) {
  const codes = [], observed = Date.parse(facts?.observedAt);
  if (facts?.format !== "bm-operational-facts-v1" || !Number.isFinite(observed) || observed > now || now - observed > 120_000) return ["MONITOR_FACTS_STALE_OR_INVALID"];
  if (facts.webReady !== true) codes.push("WEB_NOT_READY");
  if (facts.workerReady !== true) codes.push("WORKER_NOT_READY");
  if (!Number.isFinite(facts.queueLagSeconds) || facts.queueLagSeconds < 0 || facts.queueLagSeconds > 900) codes.push("QUEUE_LAG");
  if (!Number.isSafeInteger(facts.staleLeases) || facts.staleLeases !== 0) codes.push("STALE_JOB_LEASE");
  if (!facts.unresolved || Object.values(facts.unresolved).some(n => !Number.isSafeInteger(n) || n !== 0)) codes.push("QUARANTINED_JOBS");
  if (Object.entries(facts.unresolved ?? {}).some(([consumer, count]) => /pnc|ocr/u.test(consumer) && count > 0)) codes.push("OCR_FAILED");
  if (!Number.isSafeInteger(facts.notificationFailures) || facts.notificationFailures !== 0) codes.push("NOTICE_DELIVERY_FAILED_OR_UNKNOWN");
  if (!Number.isSafeInteger(facts.authenticationFailures15m) || facts.authenticationFailures15m !== 0) codes.push("AUTH_PROVIDER_FAILURE");
  if (!Number.isFinite(facts.storageUsedFraction) || facts.storageUsedFraction < 0 || facts.storageUsedFraction >= 0.8) codes.push("STORAGE_PRESSURE");
  if (facts.storageWritable !== true) codes.push("EVIDENCE_STORAGE_NOT_WRITABLE");
  const backup = facts.backup, boundary = Date.parse(backup?.boundary), verified = Date.parse(backup?.verifiedAt), uncertainty = backup?.clockUncertaintyMs;
  if (backup?.format !== "bm-offhost-receiver-receipt-v1" || backup.integrityVerified !== true || typeof backup.failureDomainEvidenceReference !== "string" || backup.failureDomainEvidenceReference.length < 1 ||
      !Number.isFinite(boundary) || boundary > now || !Number.isFinite(verified) || verified < boundary || verified > now || !Number.isFinite(uncertainty) || uncertainty < 0 || uncertainty > 5000) codes.push("OFFHOST_BACKUP_UNVERIFIED");
  else if (now - boundary + uncertainty > 900_000) codes.push("OFFHOST_BACKUP_STALE");
  if (backup?.receiverStorageUsedFraction !== undefined && (!Number.isFinite(backup.receiverStorageUsedFraction) || backup.receiverStorageUsedFraction >= 0.8)) codes.push("RECEIVER_STORAGE_PRESSURE");
  return codes;
}

/** Held until owner-authorized delivery configuration is explicitly installed.
 * Provider acceptance is not proof of recipient delivery. Unknown outcomes replay
 * the same technical-event idempotency key within this fifteen-minute window.
 */
export async function deliverOperationalAlert({ enabled = false, client, ownerBinding, from, apiKey, facts, fetcher = fetch, now = Date.now() }) {
  const codes = operationalAlertCodes(facts, now);
  if (codes.length === 0) return { status: "healthy", codes };
  if (!enabled) return { status: "held", codes };
  if (typeof from !== "string" || from.length < 3 || /[\r\n]/u.test(from) || typeof apiKey !== "string" || apiKey.length < 8) throw new Error("ALERT_DELIVERY_CONFIGURATION_REQUIRED");
  const to = await resolveBackupAlertRecipient(client, ownerBinding);
  const key = createHash("sha256").update(JSON.stringify([codes, Math.floor(now / 900_000)])).digest("hex");
  try {
    const response = await fetcher("https://api.resend.com/emails", { method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { authorization: "Bearer " + apiKey, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ from, to: [to], subject: "Business Management operational alert", text: "Technical monitoring requires attention. Codes: " + codes.join(", ") + ". Review the protected operator dashboard and recovery runbook." }) });
    return { status: response.ok ? "provider_accepted" : "failed_or_unknown", codes };
  } catch { return { status: "failed_or_unknown", codes }; }
}
