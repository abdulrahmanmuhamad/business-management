import { createHash, sign, verify, createPublicKey, createPrivateKey, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, readdir, lstat, open, readFile, writeFile, rename, copyFile, chmod } from "node:fs/promises";
import { join } from "node:path";

export const encryptedArtifactNames = Object.freeze([
  "database.dump.age", "private-evidence.tar.gz.age", "manifest.json.age", "globals.sql.age",
  "configuration.tar.gz.age", "postgres-configuration.tar.gz.age", "runtime-identities.json.age",
  "boundary-facts.json.age", "binding-manifest.json.age"
].sort());
const envelopeName = "publication.json", signatureName = "publication.sig";
const idPattern = /^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}$/u;
const shaPattern = /^[a-f0-9]{64}$/u;
const maximumArtifactBytes = 268_435_456;
const maximumSetBytes = 805_306_368;
const canonical = x => JSON.stringify(x, (_, value) => value && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
const check = (ok, code) => { if (!ok) throw new Error(code); };
const sameNames = (actual, expected) => canonical([...actual].sort()) === canonical([...expected].sort());

async function digestRegularFile(file, maximum) {
  const st = await lstat(file); check(st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= maximum, "UNSAFE_OR_OVERSIZE_ARTIFACT");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat(), hash = createHash("sha256"); let size = 0;
    for await (const bytes of handle.createReadStream({ autoClose: false })) {
      size += bytes.length; check(size <= maximum, "ARTIFACT_GREW"); hash.update(bytes);
    }
    const after = await handle.stat(); check(size === before.size && size === after.size && before.mtimeMs === after.mtimeMs, "ARTIFACT_CHANGED");
    return { bytes: size, sha256: hash.digest("hex") };
  } finally { await handle.close(); }
}
async function safeDirectory(path) { const st = await lstat(path); check(st.isDirectory() && !st.isSymbolicLink(), "UNSAFE_SET_DIRECTORY"); }
function validateEnvelope(e, expected) {
  check(e.format === "bm-signed-online-backup-v1" && idPattern.test(e.id) && e.id === expected.id, "INVALID_SET_ID");
  check(e.source === expected.source && /^[a-f0-9]{40}$/u.test(e.source) && shaPattern.test(e.configurationSha256), "UNAPPROVED_SOURCE");
  check(typeof e.boundary === "string" && Number.isFinite(Date.parse(e.boundary)) && new Date(e.boundary).toISOString() === e.boundary, "INVALID_BOUNDARY");
  check(e.writersPaused === false && e.producersComplete === true && e.controlPlaneStable === true, "INCOMPLETE_CAPTURE");
  check(Array.isArray(e.artifacts) && sameNames(e.artifacts.map(a => a.name), encryptedArtifactNames), "INCOMPLETE_SET");
  let total = 0;
  for (const a of e.artifacts) { check(Number.isSafeInteger(a.bytes) && a.bytes > 0 && a.bytes <= maximumArtifactBytes && shaPattern.test(a.sha256), "INVALID_ARTIFACT"); total += a.bytes; }
  check(total <= maximumSetBytes, "SET_SIZE_LIMIT");
}
async function syncDirectory(path) {
  // Linux source publication requires directory fsync. Windows destination uses
  // file fsync + same-volume rename; NTFS power-loss durability is a separate host assumption.
  if (process.platform === "win32") return;
  const h = await open(path, "r"); try { await h.sync(); } finally { await h.close(); }
}

/** Publish an already sealed full set. Caller owns secure capture, encryption,
 * configuration/role change exclusion and bounded producer supervision.
 * No partial deletion or overwrite is performed, including on failure.
 */
export async function publishSealedSet({ sealedDirectory, finalRoot, metadata, signingKey, readOnlyGroupId }) {
  await safeDirectory(sealedDirectory); await safeDirectory(finalRoot);
  if (readOnlyGroupId !== undefined) {
    const root = await lstat(finalRoot), sealed = await lstat(sealedDirectory);
    if (!Number.isSafeInteger(readOnlyGroupId) || readOnlyGroupId < 1 || readOnlyGroupId === 10001 ||
        root.gid !== readOnlyGroupId || sealed.gid !== readOnlyGroupId || (root.mode & 0o7777) !== 0o2750 ||
        root.uid !== process.getuid() || sealed.uid !== process.getuid()) throw new Error("READ_ONLY_PUBLICATION_GROUP_INVALID");
  }
  check(sameNames(await readdir(sealedDirectory), encryptedArtifactNames), "INCOMPLETE_SET");
  const artifacts = [];
  for (const name of encryptedArtifactNames) artifacts.push({ name, ...await digestRegularFile(join(sealedDirectory, name), maximumArtifactBytes) });
  const envelope = { ...metadata, format: "bm-signed-online-backup-v1", artifacts };
  validateEnvelope(envelope, { id: metadata.id, source: metadata.source });
  const key = createPrivateKey(signingKey); check(key.asymmetricKeyType === "ed25519", "SIGNING_KEY_TYPE");
  const bytes = Buffer.from(canonical(envelope) + "\n");
  await writeFile(join(sealedDirectory, envelopeName), bytes, { flag: "wx", mode: 0o600 });
  await writeFile(join(sealedDirectory, signatureName), sign(null, bytes, key), { flag: "wx", mode: 0o600 });
  if (readOnlyGroupId !== undefined) {
    for (const name of [...encryptedArtifactNames, envelopeName, signatureName]) {
      const file = join(sealedDirectory, name);
      if ((await lstat(file)).gid !== readOnlyGroupId) throw new Error("PUBLICATION_GROUP_NOT_INHERITED");
      await chmod(file, 0o640);
    }
    await chmod(sealedDirectory, 0o750);
  }
  for (const name of [...encryptedArtifactNames, envelopeName, signatureName]) {
    const h = await open(join(sealedDirectory, name), "r+"); try { await h.sync(); } finally { await h.close(); }
  }
  await syncDirectory(sealedDirectory);
  // Reserve unique final name. A nonempty existing completed set cannot be replaced.
  // The publication root is trusted, capture-locked, and not writable by the reader.
  const final = join(finalRoot, envelope.id);
  try { await lstat(final); throw new Error("SET_ALREADY_EXISTS"); } catch (e) { if (e.code !== "ENOENT") throw e; }
  await rename(sealedDirectory, final); await syncDirectory(finalRoot);
  return envelope;
}

/** Validate provenance/integrity with a separately pinned PUBLIC signing key.
 * This does not decrypt age ciphertext or certify producer semantics by itself.
 */
export function verifyPublicationMetadata({ bytes, signature, id, source, publicKey }) {
  check(Buffer.isBuffer(bytes) && bytes.length <= 65_536 && Buffer.isBuffer(signature) && signature.length === 64, "PUBLICATION_SIZE_INVALID");
  const key = createPublicKey(publicKey); check(key.asymmetricKeyType === "ed25519" && verify(null, bytes, key, signature), "SIGNATURE_INVALID");
  const envelope = JSON.parse(bytes.toString("utf8")); validateEnvelope(envelope, { id, source });
  check(Buffer.from(canonical(envelope) + "\n").equals(bytes), "NONCANONICAL_ENVELOPE");
  return envelope;
}

export async function verifyPublishedSet({ root, id, source, publicKey, nowMs = Date.now(), clockUncertaintyMs }) {
  check(idPattern.test(id), "INVALID_SET_ID"); await safeDirectory(root);
  const directory = join(root, id); await safeDirectory(directory);
  check(sameNames(await readdir(directory), [...encryptedArtifactNames, envelopeName, signatureName]), "INCOMPLETE_SET");
  await digestRegularFile(join(directory, envelopeName), 65_536); await digestRegularFile(join(directory, signatureName), 128);
  const bytes = await readFile(join(directory, envelopeName)), signature = await readFile(join(directory, signatureName));
  const envelope = verifyPublicationMetadata({ bytes, signature, id, source, publicKey });
  for (const artifact of envelope.artifacts) {
    const observed = await digestRegularFile(join(directory, artifact.name), maximumArtifactBytes);
    check(observed.bytes === artifact.bytes && observed.sha256 === artifact.sha256, "ARTIFACT_INTEGRITY_FAILED");
  }
  check(Number.isFinite(nowMs) && Number.isFinite(clockUncertaintyMs) && clockUncertaintyMs >= 0 && clockUncertaintyMs <= 5_000, "CLOCK_UNCERTAINTY_UNVERIFIED");
  const ageMs = nowMs - Date.parse(envelope.boundary) + clockUncertaintyMs;
  check(ageMs >= 0, "FUTURE_BOUNDARY");
  return { envelope, integrityVerified: true, ageUpperBoundMs: ageMs, rpoLimitMs: 900_000, fresh: ageMs <= 900_000,
    qualification: "Signed ciphertext integrity and conservative captured-boundary age; not a new restore or decryption proof" };
}

/** Copy only signed complete sets to a separate destination. No credential or
 * transport is inferred here; a pinned restricted SSH reader supplies sourceRoot
 * in an integration. Failed partials remain preserved; no accepted point advances.
 */
export async function copyVerifiedSet({ sourceRoot, destinationRoot, id, source, publicKey, nowMs, clockUncertaintyMs }) {
  await safeDirectory(destinationRoot);
  await verifyPublishedSet({ root: sourceRoot, id, source, publicKey, nowMs, clockUncertaintyMs });
  const partial = join(destinationRoot, ".partial-" + id + "-" + randomUUID()); await mkdir(partial, { mode: 0o700 });
  for (const name of [...encryptedArtifactNames, envelopeName, signatureName]) {
    await copyFile(join(sourceRoot, id, name), join(partial, name), constants.COPYFILE_EXCL);
    const h = await open(join(partial, name), "r+"); try { await h.sync(); } finally { await h.close(); }
  }
  // Verification needs the final set name: use a private staging root rather than
  // announcing completion before the received bytes have been validated.
  const staging = join(destinationRoot, ".verify-" + randomUUID()); await mkdir(staging, { mode: 0o700 });
  await rename(partial, join(staging, id));
  await verifyPublishedSet({ root: staging, id, source, publicKey, nowMs, clockUncertaintyMs });
  const final = join(destinationRoot, id);
  try { await lstat(final); throw new Error("SET_ALREADY_EXISTS"); } catch (e) { if (e.code !== "ENOENT") throw e; }
  await rename(join(staging, id), final); await syncDirectory(destinationRoot);
  return verifyPublishedSet({ root: destinationRoot, id, source, publicKey, nowMs, clockUncertaintyMs });
}
