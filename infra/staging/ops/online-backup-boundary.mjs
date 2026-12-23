import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, realpath, lstat } from "node:fs/promises";
import { resolve, dirname, relative, sep } from "node:path";

const keyPattern = /^tenants\/[0-9a-f-]{36}\/evidence\/[0-9a-f-]{36}\/versions\/[1-9][0-9]*\/original$/u;
const exportKeyPattern = /^customer-exports\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/bundle\.tar\.gz$/u;
const beneath = (root, path) => { const child = relative(root, path); return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !child.startsWith(sep); };

/** Capture primitive only: no timer, production credentials, stop-writer or deletion operation.
 * The caller must encrypt all output, bind globals/config/images and verify off-host
 * publication before advancing freshness. Application files must remain immutable;
 * file GC and control-plane/config changes must be excluded by the approved operator policy.
 */
export async function captureOnlineBoundary({ client, dumpSnapshot, copyObject, maximumReferences = 100_000, includeCustomerExports = true, signal }) {
  if (!Number.isSafeInteger(maximumReferences) || maximumReferences < 1 || maximumReferences > 100_000) throw new Error("REFERENCE_LIMIT_INVALID");
  const checkDeadline = () => { if (signal?.aborted) throw new Error("CAPTURE_DEADLINE_EXCEEDED"); };
  let started = false;
  try {
    checkDeadline();
    // Read the database clock BEFORE BEGIN so the boundary is a conservative lower bound.
    const boundary = (await client.query("SELECT clock_timestamp()::text AS boundary")).rows[0].boundary;
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"); started = true;
    // PostgreSQL raises rather than silently filtering rows for a non-bypass backup role.
    await client.query("SET LOCAL row_security = off");
    const snapshot = (await client.query("SELECT pg_export_snapshot() AS snapshot")).rows[0].snapshot;
    if (!/^[0-9A-F]+-[0-9A-F]+-[0-9]+$/u.test(snapshot)) throw new Error("SNAPSHOT_INVALID");
    // Documents (migration 148) share the private store but have independent
    // authoritative object rows. Omitting them yields an incomplete recovery set.
    const documentsPresent = (await client.query("SELECT to_regclass('bm.document_objects') IS NOT NULL AS present")).rows[0]?.present === true;
    // The hourly off-site copy leaves customer exports out: they are rebuilt from the same records and photos.
    const exportsPresent = includeCustomerExports && (await client.query("SELECT to_regclass('bm.customer_export_requests') IS NOT NULL AS present")).rows[0]?.present === true;
    const result = await client.query(`SELECT provider,key,bytes,sha256,kind,version FROM (
      SELECT storage_provider AS provider, storage_key AS key, byte_size::text AS bytes, checksum_sha256 AS sha256,
        'evidence_original' AS kind,object_version::text AS version
      FROM bm.evidence_object_versions
      ${documentsPresent ? "UNION SELECT 'local-private' AS provider, storage_key AS key, byte_size::text AS bytes, checksum_sha256 AS sha256,'document_original' AS kind,'1' AS version FROM bm.document_objects" : ""}
      ${exportsPresent ? `UNION SELECT 'local-private' AS provider,'customer-exports/'||tenant_id::text||'/'||id::text||'/'||lease_token::text||'/bundle.tar.gz' AS key,
        artifact_bytes::text AS bytes,artifact_sha256 AS sha256,'customer_export' AS kind,attempts::text AS version
        FROM bm.customer_export_requests WHERE state='ready'` : ""}
      ) objects ORDER BY provider,key LIMIT $1`, [maximumReferences + 1]);
    if (result.rows.length > maximumReferences) throw new Error("REFERENCE_LIMIT_EXCEEDED");
    const keys = new Map();
    for (const item of result.rows) {
      validateSnapshotReference(item);
      if (keys.has(item.key)) {
        const prior = keys.get(item.key);
        if (["provider", "bytes", "sha256", "version"].some(field => prior[field] !== item[field]) ||
            ![prior.kind,item.kind].every(kind => ["evidence_original","document_original"].includes(kind)) || prior.kind === item.kind) throw new Error("DUPLICATE_REFERENCE");
        prior.kind = "shared_original";
      } else keys.set(item.key, { ...item });
    }
    // The exported snapshot remains alive until BOTH dump and all referenced files finish.
    // Sequential execution also avoids orphan child jobs on an early reference-copy failure.
    checkDeadline();
    const database = await dumpSnapshot(snapshot);
    checkDeadline();
    if (!Number.isSafeInteger(database?.bytes) || database.bytes < 1 || !/^[a-f0-9]{64}$/u.test(database.sha256)) throw new Error("DUMP_RECEIPT_INVALID");
    const files = [];
    for (const item of keys.values()) {
      checkDeadline();
      const copied = await copyObject(item);
      checkDeadline();
      if (!copied || Object.keys(item).some(key => copied[key] !== item[key])) throw new Error("COPY_RECEIPT_INVALID");
      files.push(copied);
    }
    checkDeadline();
    await client.query("COMMIT"); started = false;
    return { format: "bm-online-boundary-v1", boundary, writersPaused: false, database, files,
      snapshotReferenceCount: files.length, freshnessEstablished: false };
  } finally {
    if (started) await client.query("ROLLBACK");
  }
}

export function validateSnapshotReference(item) {
  const derived = item.kind === "customer_export";
  if (item.provider !== "local-private" || !(derived ? exportKeyPattern : keyPattern).test(item.key) ||
      item.kind !== undefined && !["evidence_original", "document_original", "shared_original", "customer_export"].includes(item.kind) ||
      item.version !== undefined && !/^[1-9][0-9]*$/u.test(item.version) ||
      // Document originals share this store and permit 50 MiB (migration 148).
      // Evidence metadata retains its separate 20 MiB database constraint.
      // Derived exports have their independent 2 GiB producer limit; the smaller
      // whole encrypted archive/set/scratch limits still fail closed upstream.
      !/^[1-9][0-9]*$/u.test(item.bytes) || BigInt(item.bytes) > (derived ? 2_147_483_648n : 52_428_800n) ||
      !/^[a-f0-9]{64}$/u.test(item.sha256)) throw new Error("UNSUPPORTED_OR_INVALID_REFERENCE");
}

/** Copy only snapshot-referenced immutable objects, never an arbitrary live directory tar.
 * Destination is caller-owned private scratch (tmpfs for any real data), then encrypted.
 * On failure a partial scratch object may remain for diagnosis, but is never published.
 */
export async function copySnapshotObject(sourceRoot, destinationRoot, item, { signal } = {}) {
  const checkDeadline = () => { if (signal?.aborted) throw new Error("CAPTURE_DEADLINE_EXCEEDED"); };
  checkDeadline();
  validateSnapshotReference(item);
  const source = await realpath(sourceRoot), destination = await realpath(destinationRoot);
  const input = resolve(source, item.key), output = resolve(destination, item.key);
  if (!beneath(source, input) || !beneath(destination, output)) throw new Error("PATH_OUTSIDE_ROOT");
  // Application-owned canonical directories must not contain symlinks. Check every ancestor.
  let current = source;
  for (const component of item.key.split("/").slice(0, -1)) {
    current = resolve(current, component);
    if (!(await lstat(current)).isDirectory() || (await lstat(current)).isSymbolicLink()) throw new Error("UNSAFE_SOURCE_DIRECTORY");
  }
  checkDeadline();
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  if (!(await realpath(dirname(output))).startsWith(destination + sep)) throw new Error("UNSAFE_DESTINATION_DIRECTORY");
  if (!(await lstat(input)).isFile() || (await lstat(input)).isSymbolicLink()) throw new Error("UNSAFE_SOURCE_OBJECT");
  checkDeadline();
  const inputHandle = await open(input, constants.O_RDONLY | constants.O_NOFOLLOW);
  let outputHandle;
  try {
    const before = await inputHandle.stat();
    if (!before.isFile() || BigInt(before.size) !== BigInt(item.bytes)) throw new Error("OBJECT_SIZE_MISMATCH");
    outputHandle = await open(output, "wx", 0o600);
    const hash = createHash("sha256"); let bytes = 0n;
    for await (const chunk of inputHandle.createReadStream({ autoClose: false, signal })) {
      checkDeadline();
      bytes += BigInt(chunk.length); if (bytes > BigInt(item.bytes)) throw new Error("OBJECT_CHANGED");
      hash.update(chunk); let offset = 0;
      while (offset < chunk.length) { checkDeadline(); const { bytesWritten } = await outputHandle.write(chunk, offset); if (bytesWritten < 1) throw new Error("WRITE_STALLED"); offset += bytesWritten; }
    }
    checkDeadline();
    const after = await inputHandle.stat();
    if (bytes !== BigInt(item.bytes) || hash.digest("hex") !== item.sha256 || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) throw new Error("OBJECT_INTEGRITY_MISMATCH");
    await outputHandle.sync();
    return { ...item };
  } finally {
    await outputHandle?.close(); await inputHandle.close();
  }
}
