import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { verifyPublicationMetadata, verifyPublishedSet } from "./online-backup-set.mjs";

async function receiveFile(readRemote, command, path, maximum) {
  const handle = await open(path, "wx", 0o600), remote = await readRemote(command); let bytes = 0;
  try {
    await Promise.all([remote.completed, (async () => {
      for await (const chunk of remote.stream) {
        bytes += chunk.length; if (bytes > maximum) throw new Error("TRANSFER_SIZE_LIMIT");
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, offset); if (bytesWritten < 1) throw new Error("TRANSFER_WRITE_STALLED"); offset += bytesWritten;
        }
      }
    })()]);
    if (bytes < 1) throw new Error("EMPTY_REMOTE_ARTIFACT"); await handle.sync();
  } finally { remote.close?.(); await handle.close(); }
}

/** Network-capable receiver uses only the existing restricted reader protocol.
 * It pins the signing key and source SHA, verifies signed metadata BEFORE fetching
 * ciphertext, and publishes only after a second complete destination validation.
 * Failed/partial transfers cannot advance the accepted point; no deletion exists.
 */
export async function receiveOnlineBackup({ readRemote, destinationRoot, id, source, publicKey, clockUncertaintyMs, now = Date.now }) {
  if (!/^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}$/u.test(id)) throw new Error("INVALID_SET_ID");
  const rootInfo = await lstat(destinationRoot); if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("UNSAFE_RECEIVER_ROOT");
  const verify = root => verifyPublishedSet({ root, id, source, publicKey, clockUncertaintyMs, nowMs: now() });
  try {
    await lstat(join(destinationRoot, id));
    // Idempotent timer retries reverify all bytes; the original boundary remains.
    return { ...(await verify(destinationRoot)), received: false };
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const staging = join(destinationRoot, ".receive-" + randomUUID()); await mkdir(staging, { mode: 0o700 });
  try {
  const directory = join(staging, id); await mkdir(directory, { mode: 0o700 });
  await receiveFile(readRemote, `get ${id} publication.json`, join(directory, "publication.json"), 65_536);
  await receiveFile(readRemote, `get ${id} publication.sig`, join(directory, "publication.sig"), 64);
  const envelope = verifyPublicationMetadata({ bytes: await readFile(join(directory, "publication.json")), signature: await readFile(join(directory, "publication.sig")), id, source, publicKey });
  for (const artifact of envelope.artifacts) await receiveFile(readRemote, `get ${id} ${artifact.name}`, join(directory, artifact.name), artifact.bytes);
  await verify(staging);
  try { await lstat(join(destinationRoot, id)); throw new Error("SET_ALREADY_EXISTS"); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const handle = await open(directory, "r"); try { await handle.sync(); } finally { await handle.close(); }
  await rename(directory, join(destinationRoot, id));
  const root = await open(destinationRoot, "r"); try { await root.sync(); } finally { await root.close(); }
  return { ...(await verify(destinationRoot)), received: true };
  } finally {
    // Only this invocation's private, unpublished scratch can be removed. A
    // renamed completed set and every previously accepted set remain untouched.
    await rm(staging, { recursive: true, force: true });
  }
}
