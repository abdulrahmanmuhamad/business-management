import { generateKeyPairSync, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { offsitePrefix, setUpBackblaze } from "./offsite-setup.mjs";

// Called only by bin/setup-offsite-backup.sh, which reads the master key without showing it and passes it here.
const [root] = process.argv.slice(2), { BM_MASTER_KEY_ID: masterKeyId = "", BM_MASTER_KEY: masterKey = "" } = process.env;
try {
  if (!/^[A-Za-z0-9]{8,64}$/u.test(masterKeyId) || !/^[\x21-\x7e]{16,128}$/u.test(masterKey)) throw new Error("That does not look like a Backblaze key ID and key.");
  const made = await setUpBackblaze({ masterKeyId, masterKey, bucketName: `laila26-backups-${randomBytes(5).toString("hex")}` });
  const signing = generateKeyPairSync("ed25519", { privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const save = (path, text, mode = 0o600) => writeFile(`${root}/${path}`, text, { flag: "wx", mode });
  await save("secrets/offsite-signing.pem", signing.privateKey);
  await save("config/offsite-signing.pub", signing.publicKey, 0o644);
  await save("secrets/offsite.env", `BM_OFFSITE_KEY_ID='${made.keys.server.id}'\nBM_OFFSITE_KEY='${made.keys.server.secret}'\n`);
  await save("config/offsite.json", JSON.stringify({ format: "bm-offsite-config-v1", endpoint: made.endpoint, region: made.region, bucket: made.bucket, prefix: offsitePrefix,
    spoolRoot: `${root}/offsite/spool`, stateRoot: `${root}/offsite/state`, publicSigningKeyFile: `${root}/config/offsite-signing.pub` }, null, 2) + "\n");
  console.log(`
==================== SAVE THIS IN YOUR PASSWORD MANAGER (shown once) ====================
Backblaze recovery (read only)
  Endpoint:  ${made.endpoint}
  Region:    ${made.region}
  Bucket:    ${made.bucket}
  Key ID:    ${made.keys.recovery.id}
  Key:       ${made.keys.recovery.secret}

Signature check (not secret, but needed to restore)
${signing.publicKey}
-------------------- FOR GITHUB (Settings > Secrets and variables > Actions) --------------------
  OFFSITE_ENDPOINT        ${made.endpoint}
  OFFSITE_REGION          ${made.region}
  OFFSITE_BUCKET          ${made.bucket}
  OFFSITE_MONITOR_KEY_ID  ${made.keys.monitor.id}
  OFFSITE_MONITOR_KEY     ${made.keys.monitor.secret}
=========================================================================================`);
} catch (error) {
  console.error("Setup stopped: " + (/^(?:Backblaze refused|That does not look)/u.test(error?.message ?? "") ? error.message : "unexpected error (no internet, or a file already exists).")); process.exitCode = 1;
}
