import { constants } from "node:fs";
import { lstat, realpath, open, mkdir, chown } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { createHash } from "node:crypto";
import { recoveryUuid } from "./tenant-recovery-plan.mjs";

const keyPattern = /^tenants\/([0-9a-f-]{36})\/evidence\/[0-9a-f-]{36}\/versions\/[1-9][0-9]*\/original$/u;
export async function privateRecoveryRoot(path) {
  const st = await lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink() || await realpath(path) !== resolve(path) || (st.mode & 0o077) !== 0) throw new Error("RECOVERY_ROOT_NOT_PRIVATE");
  return resolve(path);
}

export function tenantRecoveryFiles(data) {
  const files = new Map();
  for (const table of data.tables.filter(item => ["evidence_object_versions", "document_objects"].includes(item.name))) {
    for (const record of table.rows) {
      const row = JSON.parse(record.value), key = row.storage_key, match = typeof key === "string" && key.match(keyPattern);
      const bytes = String(row.byte_size), provider = table.name === "document_objects" ? "local-private" : row.storage_provider;
      if (!match || match[1] !== data.tenantId || !recoveryUuid.test(match[1]) || provider !== "local-private" ||
          !/^[1-9][0-9]*$/u.test(bytes) || BigInt(bytes) > 52_428_800n || !/^[a-f0-9]{64}$/u.test(row.checksum_sha256)) throw new Error("RECOVERY_FILE_REFERENCE_INVALID");
      const file = { provider, key, bytes, sha256: row.checksum_sha256 };
      if (files.has(key) && JSON.stringify(files.get(key)) !== JSON.stringify(file)) throw new Error("RECOVERY_FILE_REFERENCE_CONFLICT");
      files.set(key, file);
    }
  }
  return [...files.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** Canonical ancestors are checked component-by-component, never followed
 * through a symlink. Created app directories retain the configured app UID/GID.
 */
export async function recoveryObjectPath(root, key, { create = false, owner } = {}) {
  if (!keyPattern.test(key)) throw new Error("RECOVERY_FILE_REFERENCE_INVALID");
  let path = root;
  for (const part of key.split("/").slice(0, -1)) {
    path = resolve(path, part);
    try {
      const st = await lstat(path);
      if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o022) !== 0) throw new Error("RECOVERY_UNSAFE_OBJECT_DIRECTORY");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (!create) return null;
      await mkdir(path, { mode: 0o700 });
      if (owner) await chown(path, owner.uid, owner.gid);
      await syncRecoveryDirectory(path); await syncRecoveryDirectory(dirname(path));
    }
  }
  return resolve(root, key);
}

export async function recoveryFileState(root, file, signal) {
  const path = await recoveryObjectPath(root, file.key);
  if (!path) return { key: file.key, state: "missing" };
  let handle;
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 52_428_800) throw new Error("RECOVERY_UNSAFE_TARGET_FILE");
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = await handle.stat(), hash = createHash("sha256"); let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
      if (signal?.aborted) throw new Error("RECOVERY_DEADLINE_EXCEEDED");
      bytes += chunk.length; if (bytes > 52_428_800) throw new Error("RECOVERY_UNSAFE_TARGET_FILE"); hash.update(chunk);
    }
    const after = await handle.stat();
    if (before.size !== bytes || after.size !== bytes || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) throw new Error("RECOVERY_FILE_CHANGED");
    const sha256 = hash.digest("hex");
    return { key: file.key, state: sha256 === file.sha256 && String(bytes) === file.bytes ? "verified" : "corrupt", bytes, sha256 };
  } catch (error) { if (error.code === "ENOENT") return { key: file.key, state: "missing" }; throw error; }
  finally { await handle?.close(); }
}

export async function syncRecoveryDirectory(path) {
  if (process.platform === "win32") return;
  const handle = await open(path, "r"); try { await handle.sync(); } finally { await handle.close(); }
}
