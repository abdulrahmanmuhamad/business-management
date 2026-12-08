import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { PlatformHealth } from "@bm/database";

/**
 * OP-04: turns measured facts into honest states. "healthy" only from a measurement that passed; "degraded" from a
 * measurement that failed; "unconfigured" when the feature is deliberately not set up; "unknown" when this process
 * cannot see the fact. Unconfigured and unknown are never shown as healthy.
 */
export type HealthState = "healthy" | "degraded" | "unconfigured" | "unknown";
export interface HealthLine { readonly id: string; readonly label: string; readonly state: HealthState; readonly detail: string }

export function jobLines(health: PlatformHealth): HealthLine[] {
  const unresolved = Object.entries(health.jobs.unresolved).filter(([, count]) => count > 0);
  const total = unresolved.reduce((sum, [, count]) => sum + count, 0);
  return [
    { id: "jobs.unresolved", label: "Failed background work", state: total === 0 ? "healthy" : "degraded",
      detail: total === 0 ? "No quarantined jobs waiting for an operator." : `${total} quarantined: ${unresolved.map(([consumer, count]) => `${consumer} ${count}`).join(", ")}. Each stays until resolved; another job succeeding does not clear it.` },
    { id: "jobs.queue", label: "Background queue", state: health.jobs.oldest_waiting_seconds > 900 || health.jobs.stale_leases > 0 ? "degraded" : "healthy",
      detail: `${health.jobs.waiting} due now (oldest ${minutes(health.jobs.oldest_waiting_seconds)}), ${health.jobs.running} running, ${health.jobs.stale_leases} with an expired lease.` },
    { id: "outbox.queue", label: "Event deliveries", state: health.outbox.oldest_waiting_seconds > 900 ? "degraded" : "healthy",
      detail: `${health.outbox.waiting} due now (oldest ${minutes(health.outbox.oldest_waiting_seconds)}).` }
  ];
}

/** Provider configuration from the environment: presence only, never a value. */
export function configurationLines(env: Readonly<Record<string, string | undefined>>): HealthLine[] {
  const set = (name: string) => (env[name] ?? "").trim() !== "";
  const mail = env.AUTH_MAIL_MODE ?? "";
  return [
    { id: "mail", label: "Sign-in and notice email", state: mail === "capture" ? "unconfigured" : "unknown",
      detail: mail === "capture" ? "Capture mode: messages are not delivered (development/test)." : mail === "external" ? "External mail configured; successful delivery has not been measured here. Check message delivery status." : "Mail configuration or delivery health is unknown." },
    { id: "external", label: "External notifications (push/email fallback)", state: env.NOTIFICATION_EXTERNAL_ENABLED === "true" ? "unknown" : "unconfigured",
      detail: env.NOTIFICATION_EXTERNAL_ENABLED === "true" ? "Enabled; provider delivery has not been measured here." : "Switched off; in-app notices only." },
    { id: "ocr", label: "PNC photo reading", state: set("PNC_OCR_PYTHON") ? "unknown" : "unconfigured",
      detail: set("PNC_OCR_PYTHON") ? "Reader configured; successful photo processing has not been measured here." : "Not configured; PNC totals are typed by hand." }
  ];
}

/**
 * The latest ACCEPTED backup: the newest verification receipt (written only after a backup set passed authenticated
 * verification), aged by the set's own UTC name. Unknown when the receipts are not visible to this process; never
 * inferred from a folder's modified time.
 */
export async function backupLine(directory: string | undefined, now = Date.now()): Promise<HealthLine> {
  if (directory === undefined || directory.trim() === "")
    return { id: "backup", label: "Latest accepted backup", state: "unknown", detail: "Backup receipts are not visible to the web process. Use infra/staging/bin/recovery-status.sh on the host." };
  try {
    const names = (await readdir(directory)).filter(name => /^\d{8}T\d{6}Z-[0-9a-f]{12}\.verified$/u.test(name)).sort();
    const newest = names.at(-1);
    if (newest === undefined) return { id: "backup", label: "Latest accepted backup", state: "degraded", detail: "No verified backup receipt." };
    const path = join(directory, newest), info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 16_384)
      return { id: "backup", label: "Latest accepted backup", state: "degraded", detail: "Backup receipt is not a bounded regular file." };
    const receipt = JSON.parse(await readFile(path, "utf8")) as { format?: unknown; backup_set?: unknown; verified_at?: unknown; artifacts?: unknown };
    const stamp = newest.slice(0, 16), at = Date.parse(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`);
    const verified = typeof receipt.verified_at === "string" ? Date.parse(receipt.verified_at) : Number.NaN;
    const artifactNames = ["database.dump.age", "manifest.json.age", "private-evidence.tar.gz.age"];
    const validArtifacts = Array.isArray(receipt.artifacts) && receipt.artifacts.length === 3 && receipt.artifacts.every((artifact: unknown, index: number) => {
      if (typeof artifact !== "object" || artifact === null) return false;
      const item = artifact as Record<string, unknown>;
      return item.name === artifactNames[index] && typeof item.bytes === "number" && Number.isSafeInteger(item.bytes) && item.bytes > 0 && typeof item.sha256 === "string" && /^[0-9a-f]{64}$/u.test(item.sha256);
    });
    if (!Number.isFinite(now) || !Number.isFinite(at) || at > now || verified < at || verified > now || !Number.isFinite(verified) ||
        new Date(at).toISOString().replace(/[-:]/gu, "").replace(".000", "") !== stamp ||
        receipt.format !== "bm-backup-verified-v2" || receipt.backup_set !== newest.replace(/\.verified$/u, "") || !validArtifacts)
      return { id: "backup", label: "Latest accepted backup", state: "degraded", detail: "Backup receipt identity, contents or clock is invalid." };
    const age = (now - at) / 1000;
    // A local receipt is an operator attestation, not a fresh byte check or off-host proof.
    return { id: "backup", label: "Latest accepted backup", state: age <= 900 ? "unknown" : "degraded",
      detail: `${newest.replace(/\.verified$/u, "")}, ${minutes(Math.floor(age))} old (target 15 min). Local verification receipt only; current artifact integrity and off-host recovery are not measured here.` };
  } catch {
    return { id: "backup", label: "Latest accepted backup", state: "unknown", detail: "Backup receipts could not be read." };
  }
}

export function releaseLine(sha: string | undefined): HealthLine {
  return /^[0-9a-f]{40}$/u.test(sha ?? "") ? { id: "release", label: "Release", state: "healthy", detail: (sha ?? "").slice(0, 12) }
    : { id: "release", label: "Release", state: "unknown", detail: "Release identity not set." };
}

function minutes(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 7200) return `${Math.floor(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)} h`;
}

/** What an operator should suggest for a reported save, from its attempts (technical metadata only). */
export function recoveryAdvice(attempts: readonly { readonly method: string; readonly status: number; readonly outcome: string }[]): string {
  const saves = attempts.filter(item => item.method !== "GET" && item.method !== "HEAD");
  if (saves.length === 0) return attempts.length === 0 ? "No attempt with this reference in the last 30 days." : "A read only; nothing was saved by it.";
  if (saves.some(item => item.status >= 200 && item.status < 300)) return "The server accepted this save. Ask the person to use Check and finish: it returns the stored receipt without saving it again.";
  if (saves.every(item => item.status >= 400 && item.status < 500 && item.status !== 409 && item.status !== 429)) return "The server refused this save; nothing was stored. The person can correct it and save again.";
  return "The outcome is not confirmed. Ask the person to use Check and finish (it re-sends the same entry with the same key, so it cannot be saved twice).";
}
