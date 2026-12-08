import { randomUUID } from "node:crypto";
import { lstat, open, readFile, readdir, rename, statfs, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { createVersionedS3BackupClient, readS3Body } from "./s3-backup-client.mjs";
import { publishS3Backup, receiveS3Backup } from "./s3-backup-transfer.mjs";
import { emitMonitorSignal } from "./monitor-signal.mjs";

const readPrivateJSON = async path => {
  const info = await lstat(path);
  if (!isAbsolute(path) || !info.isFile() || info.isSymbolicLink() || info.size > 65_536 || (info.mode & 0o077) !== 0) throw new Error("PRIVATE_S3_PROFILE_REQUIRED");
  return JSON.parse(await readFile(path, "utf8"));
};
const save = async (root, name, value) => {
  const temporary = join(root, ".receipt-" + randomUUID());
  await writeFile(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
  const file = await open(temporary, "r"); try { await file.sync(); } finally { await file.close(); }
  await rename(temporary, join(root, name));
  const directory = await open(root, "r"); try { await directory.sync(); } finally { await directory.close(); }
};

if (process.env.BM_S3_BACKUP_ENABLED !== "true") {
  console.log("S3_BACKUP_HELD: explicit owner-installed provider configuration is not enabled.");
} else {
  try {
    const mode = process.argv[2], config = await readPrivateJSON(process.argv[3]);
    if (!["publish", "recover", "list"].includes(mode) || config.format !== "bm-versioned-s3-backup-v1" || !/^[a-f0-9]{40}$/u.test(config.source) ||
        !Number.isFinite(config.clockUncertaintyMs) || config.clockUncertaintyMs < 0 || config.clockUncertaintyMs > 5000) throw new Error("INVALID_S3_BACKUP_PROFILE");
    if (config.provider === "spaces" && new URL(config.endpoint).origin !== "https://" + config.region + ".digitaloceanspaces.com") throw new Error("SPACES_REGIONAL_ENDPOINT_REQUIRED");
    if (!["spaces", "s3-compatible"].includes(config.provider)) throw new Error("INVALID_S3_BACKUP_PROVIDER");
    const client = createVersionedS3BackupClient({ ...config, accessKeyId: process.env.BM_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.BM_S3_SECRET_ACCESS_KEY, signal: AbortSignal.timeout(240_000) });
    if (mode === "list") {
      console.log(JSON.stringify(await client.listCompletePage({ continuationToken: process.argv[4] })));
    } else {
      const publicKey = await readFile(config.publicSigningKeyFile, "utf8");
      const receiptInfo = await lstat(config.receiptDirectory);
      if (!isAbsolute(config.receiptDirectory) || !receiptInfo.isDirectory() || receiptInfo.isSymbolicLink() || (receiptInfo.mode & 0o077) !== 0) throw new Error("PRIVATE_S3_RECEIPT_DIRECTORY_REQUIRED");
      if (mode === "publish") {
        const id = process.argv[4] ?? (await readdir(config.sourceRoot)).filter(name => /^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}$/u.test(name) && name.endsWith(config.source.slice(0, 12))).sort().at(-1);
        if (!id) throw new Error("NO_APPROVED_LOCAL_SET");
        let prior;
        try { prior = await readPrivateJSON(join(config.receiptDirectory, "latest-s3-pointer.json")); } catch { prior = null; }
        let result;
        if (prior?.format === "bm-s3-offhost-set-v1" && prior.id === id && prior.source === config.source && prior.integrityVerified === true) {
          // Reuse the existing verified immutable versions; do not upload another
          // copy or claim another readback. The captured boundary never advances.
          const ageUpperBoundMs = Date.now() - Date.parse(prior.boundary) + config.clockUncertaintyMs;
          if (!Number.isFinite(ageUpperBoundMs) || ageUpperBoundMs < 0) throw new Error("INVALID_S3_RECEIPT_CLOCK");
          result = { ...prior, ageUpperBoundMs, fresh: ageUpperBoundMs <= 900_000, repeatedVerification: false };
        } else {
          result = await publishS3Backup({ client, sourceRoot: config.sourceRoot, id, source: config.source, publicKey, clockUncertaintyMs: config.clockUncertaintyMs });
          await save(config.receiptDirectory, result.pointer.key.split("/").at(-1), result);
          await save(config.receiptDirectory, "latest-s3-pointer.json", result);
          await save(config.receiptDirectory, "accepted-status.json", { format: "bm-offhost-receiver-receipt-v1", id: result.id, source: result.source,
            boundary: result.boundary, verifiedAt: new Date().toISOString(), clockUncertaintyMs: config.clockUncertaintyMs, integrityVerified: true,
            failureDomainEvidenceReference: config.failureDomainEvidenceReference ?? null, transport: "s3-version-pinned-readback" });
        }
        console.log(JSON.stringify({ format: "bm-s3-publication-result-v1", id: result.id, boundary: result.boundary, ageUpperBoundMs: result.ageUpperBoundMs,
          fresh: result.fresh, repeatedVerification: result.repeatedVerification ?? true }));
        if (!result.fresh) process.exitCode = 1;
      } else {
        let receipt;
        if (config.recoveryPointerFile) receipt = await readPrivateJSON(config.recoveryPointerFile);
        else {
          // After losing the source host, a read-only list page discovers
          // completion keys. Pin the selected version, then authenticate all
          // signed metadata/bytes before accepting the recovered candidate.
          const key = process.argv[4], versionId = await client.currentVersion(key);
          const bytes = await readS3Body(await client.getObject(key, versionId), 65_536), completed = JSON.parse(bytes.toString("utf8"));
          receipt = { id: completed.id, pointer: { key, versionId, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } };
        }
        const disk = await statfs(config.destinationRoot, { bigint: true });
        if (disk.blocks < 1n || Number((disk.blocks - disk.bavail) * 10_000n / disk.blocks) / 10_000 >= 0.8) throw new Error("S3_RECOVERY_STORAGE_PRESSURE");
        const result = await receiveS3Backup({ client, pointer: receipt.pointer, destinationRoot: config.destinationRoot, id: receipt.id,
          source: config.source, publicKey, clockUncertaintyMs: config.clockUncertaintyMs });
        console.log(JSON.stringify({ id: result.envelope.id, integrityVerified: result.integrityVerified, ageUpperBoundMs: result.ageUpperBoundMs,
          qualification: "Recovered ciphertext only; age authentication and full-service restore remain required." }));
      }
    }
  } catch {
    console.error("S3_BACKUP_FAILED: no new verified off-host point is claimed. Review protected configuration, versions, clock and provider access.");
    process.exitCode = 1;
  } finally {
    if (process.exitCode === 1) {
      const signal = await emitMonitorSignal({ enabled: process.env.MONITOR_SIGNAL_ENABLED === "true", endpoint: process.env.MONITOR_SIGNAL_URL, kind: "failed" })
        .catch(() => ({ signal: "failed_or_unknown" }));
      console.log(JSON.stringify(signal));
    }
  }
}
