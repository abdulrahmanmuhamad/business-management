const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
/** Resolve only the explicitly bound owner account in its approved tenant.
 * Caller retains returned address privately; never infer it from git, demo seeds,
 * Gmail or a first-row LIMIT. Source access and actual owner binding are required.
 */
export async function resolveBackupAlertRecipient(client, { ownerUserId, tenantId }) {
  if (!uuid.test(ownerUserId) || !uuid.test(tenantId)) throw new Error("OWNER_BINDING_REQUIRED");
  const result = await client.query(`SELECT u.email FROM bm_auth.users u
    JOIN bm.tenant_memberships m ON m.user_id=u.id
    WHERE u.id=$1 AND m.tenant_id=$2 AND u.status='active' AND u.email_verified=true
      AND m.status='active' AND m.role='primary_owner'`, [ownerUserId, tenantId]);
  if (result.rows.length !== 1 || typeof result.rows[0].email !== "string" ||
      !/^[^@\s\r\n]+@[^@\s\r\n]+\.[^@\s\r\n]+$/u.test(result.rows[0].email) || result.rows[0].email.length > 254) throw new Error("VERIFIED_OWNER_EMAIL_REQUIRED");
  return result.rows[0].email;
}
/** Technical-only event for an approved email adapter. Does not send mail. */
export function backupAlertEvent({ code, ageUpperBoundMs = null }) {
  const allowed = ["CAPTURE_FAILED", "PUBLICATION_FAILED", "ACCESS_LOST", "SIGNATURE_INVALID", "ARTIFACT_INTEGRITY_FAILED", "MISSED_HEARTBEAT", "CLOCK_UNVERIFIED", "FRESHNESS"];
  if (!allowed.includes(code) || (ageUpperBoundMs !== null && (!Number.isFinite(ageUpperBoundMs) || ageUpperBoundMs < 0))) throw new Error("INVALID_BACKUP_ALERT");
  if (code === "FRESHNESS" && ageUpperBoundMs === null) throw new Error("BACKUP_AGE_REQUIRED");
  return { format: "bm-backup-alert-v1", code, severity: code !== "FRESHNESS" || ageUpperBoundMs >= 720_000 ? "critical" : ageUpperBoundMs >= 600_000 ? "warning" : "healthy", ageUpperBoundMs,
    rpoLimitMs: 900_000, criterionFailed: code === "FRESHNESS" ? ageUpperBoundMs > 900_000 : null,
    subject: "Business Management backup protection", containsBusinessRecords: false };
}
