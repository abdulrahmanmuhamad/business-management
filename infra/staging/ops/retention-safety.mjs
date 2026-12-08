import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const setPattern = /^\d{8}T\d{6}Z-[0-9a-f]{12}$/u;
const files = ["database.dump.age", "manifest.json.age", "private-evidence.tar.gz.age"];
const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);

export function backupInstant(name) {
  if (!setPattern.test(name)) return null;
  const stamp = name.slice(0, 16);
  const at = Date.parse(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`);
  return Number.isFinite(at) && new Date(at).toISOString().replace(/[-:]/gu, "").replace(".000", "") === stamp ? at : null;
}

/** Bind authorization and recovery attestations to these bytes, not marker existence. */
export async function backupBinding(root, name) {
  if (backupInstant(name) === null) return null;
  try {
    const directory = join(root, name), info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || (await readdir(directory)).sort().join("\n") !== files.join("\n")) return null;
    const artifacts = [];
    for (const file of files) {
      const handle = await open(join(directory, file), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const before = await handle.stat(); if (!before.isFile() || before.size < 1) return null;
        const hash = createHash("sha256"); let bytes = 0;
        for await (const chunk of handle.createReadStream({ autoClose: false })) { bytes += chunk.length; hash.update(chunk); }
        const after = await handle.stat();
        if (bytes !== before.size || bytes !== after.size || before.mtimeMs !== after.mtimeMs) return null;
        artifacts.push({ name: file, bytes, sha256: hash.digest("hex") });
      } finally { await handle.close(); }
    }
    return { artifacts, sha256: createHash("sha256").update(canonical({ backup_set: name, artifacts })).digest("hex") };
  } catch { return null; }
}

async function receipt(directory, filename) {
  try {
    const path = join(directory, filename), info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size < 2 || info.size > 16_384) return null;
    return JSON.parse(await readFile(path, "utf8"));
  } catch { return null; }
}

function attests(item, { name, binding, kind, now }) {
  const at = backupInstant(name), verified = Date.parse(String(item?.verified_at));
  if (item?.format !== "bm-retention-attestation-v1" || item.kind !== kind || item.backup_set !== name ||
      item.binding_sha256 !== binding.sha256 || at === null || at > now || !Number.isFinite(verified) || verified < at || verified > now) return false;
  if (kind === "offhost-verified") return typeof item.destination_id === "string" && item.destination_id.trim().length > 0 && item.separate_failure_domain === true;
  if (kind === "restore-verified") return ["sign_in", "read", "write", "worker", "evidence"].every(check => item.checks?.[check] === true) && item.isolated_target === true;
  return kind === "owner-approved" && typeof item.approved_by === "string" && item.approved_by.trim().length > 0;
}

/** No deletion operation. Returns exact candidates only with a newer, still-intact,
 * off-host and service-restored set that this same sweep will retain. Old empty
 * markers never authorize deletion. Attestations are operator evidence, not tests.
 */
export async function safeRetentionCandidates({ root, approvals, keep, candidates, now = Date.now() }) {
  if (!Number.isFinite(now) || !Array.isArray(keep) || !Array.isArray(candidates)) throw new Error("INVALID_RETENTION_PLAN");
  const verified = [];
  for (const name of keep) {
    const binding = await backupBinding(root, name); if (binding === null) continue;
    const valid = await Promise.all(["offhost-verified", "restore-verified"].map(async kind =>
      attests(await receipt(approvals, `${name}.${kind}`), { name, binding, kind, now })));
    if (valid.every(Boolean)) verified.push(name);
  }
  const eligible = [];
  for (const name of candidates) {
    if (keep.includes(name) || !verified.some(newer => backupInstant(newer) > backupInstant(name))) continue;
    const binding = await backupBinding(root, name); if (binding === null) continue;
    const valid = await Promise.all(["offhost-verified", "restore-verified", "owner-approved"].map(async kind =>
      attests(await receipt(approvals, `${name}.${kind}`), { name, binding, kind, now })));
    if (valid.every(Boolean)) eligible.push({ name, binding: binding.sha256, retainedSuccessor: verified.find(newer => backupInstant(newer) > backupInstant(name)) });
  }
  return eligible;
}
