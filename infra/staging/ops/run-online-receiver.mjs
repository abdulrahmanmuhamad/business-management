import { spawn } from "node:child_process";
import { lstat, readFile, rename, statfs, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { receiveOnlineBackup } from "./receive-online-backup.mjs";

const timeout = AbortSignal.timeout(240_000);
try {
  const path = process.argv[2], info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 16_384 || (info.mode & 0o077) !== 0) throw new Error("PRIVATE_RECEIVER_PROFILE_REQUIRED");
  const config = JSON.parse(await readFile(path, "utf8"));
  if (config.format !== "bm-restricted-backup-receiver-v1" || !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/u.test(config.host) || !/^[a-z_][a-z0-9_-]{0,31}$/u.test(config.user) ||
      !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 || !/^[a-f0-9]{40}$/u.test(config.source) || process.platform !== "linux") throw new Error("INVALID_RECEIVER_PROFILE");
  const storage = await statfs(config.destinationRoot, { bigint: true });
  const receiverStorageUsedFraction = storage.blocks > 0n ? Number((storage.blocks - storage.bavail) * 10_000n / storage.blocks) / 10_000 : null;
  if (receiverStorageUsedFraction === null || receiverStorageUsedFraction >= 0.8) throw new Error("RECEIVER_STORAGE_PRESSURE");
  const ssh = command => {
    const child = spawn("ssh", ["-F", "/dev/null", "-T", "-p", String(config.port), "-i", config.privateKeyFile,
      "-o", `UserKnownHostsFile=${config.knownHostsFile}`, "-o", "StrictHostKeyChecking=yes", "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
      "-o", "ClearAllForwardings=yes", "-o", "ConnectionAttempts=1", "-o", "ConnectTimeout=10", "--", `${config.user}@${config.host}`, command],
    { signal: timeout, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
    const completed = new Promise((resolve, reject) => {
      child.once("error", () => reject(new Error("RESTRICTED_READER_FAILED")));
      child.once("exit", code => code === 0 ? resolve() : reject(new Error("RESTRICTED_READER_FAILED")));
    });
    return { stream: child.stdout, completed, close: () => child.kill("SIGKILL") };
  };
  const listing = ssh("list"); let bytes = 0, chunks = [];
  try {
    await Promise.all([listing.completed, (async () => {
      for await (const chunk of listing.stream) { bytes += chunk.length; if (bytes > 16_384) throw new Error("READER_LIST_SIZE_LIMIT"); chunks.push(chunk); }
    })()]);
  } finally { listing.close(); }
  const page = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (page.format !== "bm-backup-list-v1" || !Array.isArray(page.sets) || page.sets.length < 1 || page.sets.length > 100 ||
      page.sets.some(id => typeof id !== "string" || !/^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}$/u.test(id))) throw new Error("INVALID_READER_LIST");
  const result = await receiveOnlineBackup({ readRemote: ssh, destinationRoot: config.destinationRoot, id: page.sets[0], source: config.source,
    publicKey: await readFile(config.publicSigningKeyFile, "utf8"), clockUncertaintyMs: config.clockUncertaintyMs });
  const receipt = { format: "bm-offhost-receiver-receipt-v1", id: result.envelope.id, source: result.envelope.source,
    boundary: result.envelope.boundary, verifiedAt: new Date().toISOString(), clockUncertaintyMs: config.clockUncertaintyMs,
    integrityVerified: result.integrityVerified, receiverStorageUsedFraction, failureDomainEvidenceReference: config.failureDomainEvidenceReference ?? null };
  const temporary = join(config.destinationRoot, ".accepted-status-" + randomUUID());
  await writeFile(temporary, JSON.stringify(receipt) + "\n", { mode: 0o600, flag: "wx" });
  await rename(temporary, join(config.destinationRoot, "accepted-status.json"));
  console.log(JSON.stringify({ format: "bm-offhost-receiver-result-v1", id: result.envelope.id, boundary: result.envelope.boundary,
    integrityVerified: result.integrityVerified, ageUpperBoundMs: result.ageUpperBoundMs, fresh: result.fresh,
    qualification: "Receiver host identity/failure domain and age decryption/full-service recovery need independent operator proof." }));
  if (!result.fresh) process.exitCode = 1;
} catch {
  console.error("OFFHOST_RECEIVER_FAILED: accepted point was not advanced; check pinned source, clock and protected receiver configuration."); process.exitCode = 1;
}
