import { lstat, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { checkOffsiteFreshness, listOffsiteSets, publishOffsiteSet, readStoredObjects, restoreOffsiteSet } from "./offsite-backup.mjs";
import { createVersionedS3BackupClient } from "./s3-backup-client.mjs";

// known | publish     on the server (config file)
// list | restore      on a recovery computer (config file with the read key)
// check               anywhere, only needs permission to list names (environment variables)
const mode = process.argv[2];
async function privateConfig(path) {
  const info = await lstat(path);
  if (!isAbsolute(path) || !info.isFile() || info.isSymbolicLink() || info.size > 65_536 || (info.mode & 0o077) !== 0) throw new Error("PRIVATE_CONFIG_REQUIRED");
  const value = JSON.parse(await readFile(path, "utf8"));
  if (value.format !== "bm-offsite-config-v1") throw new Error("PRIVATE_CONFIG_REQUIRED");
  return value;
}
const connect = target => createVersionedS3BackupClient({ ...target, accessKeyId: process.env.BM_OFFSITE_KEY_ID ?? "", secretAccessKey: process.env.BM_OFFSITE_KEY ?? "", requestTimeoutMs: 120_000 });
try {
  if (mode === "check") {
    const result = await checkOffsiteFreshness({ maximumAgeMinutes: Number(process.env.BM_OFFSITE_MAX_AGE_MINUTES || 180),
      s3: connect({ endpoint: process.env.BM_OFFSITE_ENDPOINT ?? "", region: process.env.BM_OFFSITE_REGION ?? "", bucket: process.env.BM_OFFSITE_BUCKET ?? "", prefix: process.env.BM_OFFSITE_PREFIX || "laila26" }) });
    console.log(`Newest off-site backup ${result.id} is ${result.ageMinutes} minutes old.`);
  } else {
    const config = await privateConfig(process.argv[3] ?? "");
    if (mode === "known") console.log(JSON.stringify([...await readStoredObjects(config.stateRoot)]));
    else if (mode === "publish") console.log(JSON.stringify(await publishOffsiteSet({ s3: connect(config), spoolRoot: config.spoolRoot, stateRoot: config.stateRoot, publicKey: await readFile(config.publicSigningKeyFile, "utf8") })));
    else if (mode === "list") for (const set of await listOffsiteSets(connect(config))) console.log(`${set.id}  ${set.tier.padEnd(7)}  ${set.takenAt}`);
    else if (mode === "restore") console.log(JSON.stringify(await restoreOffsiteSet({ s3: connect(config), id: process.argv[4], publicKey: await readFile(config.publicSigningKeyFile, "utf8"),
      identityFile: config.identityFile, destinationRoot: config.destinationRoot }), null, 2));
    else throw new Error("UNKNOWN_MODE");
  }
} catch (error) {
  console.error("OFFSITE_BACKUP_FAILED: " + (/^[A-Z][A-Z0-9_]+$/u.test(error?.message ?? "") ? error.message : "unexpected error")); process.exitCode = 1;
}
