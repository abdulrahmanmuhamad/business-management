import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { encryptedArtifactNames, verifyPublicationMetadata, verifyPublishedSet } from "./online-backup-set.mjs";
import { receiveOnlineBackup } from "./receive-online-backup.mjs";
import { readS3Body } from "./s3-backup-client.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const setId = /^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}$/u;
const names = [...encryptedArtifactNames, "publication.json", "publication.sig"].sort();
const maximum = name => name === "publication.json" ? 65_536 : name === "publication.sig" ? 64 : 268_435_456;

function validateCompletion(completion, { prefix, id, source }) {
  if (completion?.format !== "bm-s3-complete-set-v1" || !setId.test(id) || completion.id !== id || completion.source !== source ||
      !uuid.test(completion.transferId) || !Array.isArray(completion.objects) || completion.objects.length !== names.length ||
      !Number.isFinite(Date.parse(completion.boundary))) throw new Error("INVALID_S3_COMPLETION");
  const observed = completion.objects.map(item => item.name).sort();
  if (JSON.stringify(observed) !== JSON.stringify(names)) throw new Error("INCOMPLETE_S3_SET");
  for (const item of completion.objects) {
    if (item.key !== prefix + "/sets/" + id + "/" + completion.transferId + "/" + item.name ||
        typeof item.versionId !== "string" || item.versionId === "null" || item.versionId.length < 1 || item.versionId.length > 1024 ||
        !Number.isSafeInteger(item.bytes) || item.bytes < 1 || item.bytes > maximum(item.name) || !/^[a-f0-9]{64}$/u.test(item.sha256)) throw new Error("INVALID_S3_OBJECT_BINDING");
  }
}

async function verifyRemoteObject(client, object) {
  const response = await client.getObject(object.key, object.versionId), digest = createHash("sha256"); let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.length; if (bytes > object.bytes) throw new Error("S3_READBACK_LENGTH_MISMATCH"); digest.update(chunk);
  }
  if (bytes !== object.bytes || digest.digest("hex") !== object.sha256) throw new Error("S3_READBACK_INTEGRITY_FAILED");
}

async function remoteMetadata(client, completion, publicKey) {
  const get = async name => {
    const item = completion.objects.find(object => object.name === name);
    const bytes = await readS3Body(await client.getObject(item.key, item.versionId), maximum(name));
    if (bytes.length !== item.bytes || hash(bytes) !== item.sha256) throw new Error("S3_READBACK_INTEGRITY_FAILED");
    return bytes;
  };
  const envelope = verifyPublicationMetadata({ bytes: await get("publication.json"), signature: await get("publication.sig"),
    id: completion.id, source: completion.source, publicKey });
  if (envelope.boundary !== completion.boundary) throw new Error("S3_BOUNDARY_CHANGED");
  for (const artifact of envelope.artifacts) {
    const object = completion.objects.find(item => item.name === artifact.name);
    if (!object || object.bytes !== artifact.bytes || object.sha256 !== artifact.sha256) throw new Error("S3_SIGNED_ARTIFACT_BINDING_MISMATCH");
  }
}

/** Unique immutable transfer keys avoid assuming conditional PUT support in
 * Spaces. Every uploaded version is read back by versionId, and the completion
 * record is uploaded LAST. No DELETE, mutable latest pointer or completed-set
 * replacement exists. Interrupted uploads leave unaccepted encrypted versions.
 */
export async function publishS3Backup({ client, sourceRoot, id, source, publicKey, clockUncertaintyMs, now = Date.now, transferId = randomUUID() }) {
  if (!uuid.test(transferId)) throw new Error("INVALID_S3_TRANSFER_ID");
  const verified = await verifyPublishedSet({ root: sourceRoot, id, source, publicKey, clockUncertaintyMs, nowMs: now() });
  await client.requireVersioning();
  const completion = { format: "bm-s3-complete-set-v1", id, source, boundary: verified.envelope.boundary, transferId, objects: [] };
  for (const name of names) {
    const handle = await open(join(sourceRoot, id, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    let stream;
    try {
      const info = await handle.stat(); if (!info.isFile() || info.size < 1 || info.size > maximum(name)) throw new Error("UNSAFE_S3_SOURCE_ARTIFACT");
      const signed = verified.envelope.artifacts.find(item => item.name === name);
      const sha256 = signed?.sha256 ?? hash(await readFile(join(sourceRoot, id, name)));
      const bytes = signed?.bytes ?? info.size;
      if (bytes !== info.size) throw new Error("S3_SOURCE_CHANGED");
      stream = handle.createReadStream({ autoClose: false });
      const object = await client.putObject(client.prefix + "/sets/" + id + "/" + transferId + "/" + name, { body: stream, bytes, sha256 });
      completion.objects.push({ name, ...object });
    } finally { stream?.destroy(); await handle.close(); }
  }
  validateCompletion(completion, { prefix: client.prefix, id, source });
  for (const object of completion.objects) await verifyRemoteObject(client, object);
  await remoteMetadata(client, completion, publicKey);
  const bytes = Buffer.from(JSON.stringify(completion) + "\n");
  if (bytes.length > 65_536) throw new Error("S3_COMPLETION_SIZE_LIMIT");
  const pointer = await client.putObject(client.prefix + "/complete/" + id + "/" + transferId + ".json", { body: bytes, bytes: bytes.length, sha256: hash(bytes) });
  await verifyRemoteObject(client, pointer);
  // A copied or retried set retains its original DB capture boundary.
  const ageUpperBoundMs = now() - Date.parse(completion.boundary) + clockUncertaintyMs;
  if (ageUpperBoundMs < 0) throw new Error("S3_CAPTURE_CLOCK_INVALID");
  return { format: "bm-s3-offhost-set-v1", id, source, boundary: completion.boundary, pointer, integrityVerified: true, ageUpperBoundMs, fresh: ageUpperBoundMs <= 900_000,
    qualification: "Version-specific provider readback, not age decryption or a working-service restore." };
}

/** Read-only recovery with independent credentials. The completion pointer is
 * pinned by key/version/hash from a retained receipt; after source-host loss,
 * listCompletePage + currentVersion discovers a candidate to authenticate.
 */
export async function receiveS3Backup({ client, pointer, destinationRoot, id, source, publicKey, clockUncertaintyMs, now = Date.now }) {
  if (!setId.test(id) || !pointer?.key?.startsWith(client.prefix + "/complete/" + id + "/") || !pointer.key.endsWith(".json") ||
      !/^[a-f0-9]{64}$/u.test(pointer.sha256) || !Number.isSafeInteger(pointer.bytes) || pointer.bytes < 1 || pointer.bytes > 65_536) throw new Error("INVALID_S3_RECOVERY_POINTER");
  await client.requireVersioning();
  const bytes = await readS3Body(await client.getObject(pointer.key, pointer.versionId), 65_536);
  if (bytes.length !== pointer.bytes || hash(bytes) !== pointer.sha256) throw new Error("S3_COMPLETION_INTEGRITY_FAILED");
  const completion = JSON.parse(bytes.toString("utf8")); validateCompletion(completion, { prefix: client.prefix, id, source });
  if (pointer.key !== client.prefix + "/complete/" + id + "/" + completion.transferId + ".json") throw new Error("S3_COMPLETION_KEY_MISMATCH");
  await remoteMetadata(client, completion, publicKey);
  const readRemote = async command => {
    const [, requestedId, name] = command.split(" ");
    if (requestedId !== id) throw new Error("S3_READ_SCOPE_MISMATCH");
    const object = completion.objects.find(item => item.name === name); if (!object) throw new Error("S3_READ_SCOPE_MISMATCH");
    const response = await client.getObject(object.key, object.versionId);
    return { stream: response.body, completed: Promise.resolve(), close: () => { void response.body?.cancel().catch(() => undefined); } };
  };
  const result = await receiveOnlineBackup({ readRemote, destinationRoot, id, source, publicKey, clockUncertaintyMs, now });
  if (result.envelope.boundary !== completion.boundary) throw new Error("S3_BOUNDARY_CHANGED");
  return result;
}
