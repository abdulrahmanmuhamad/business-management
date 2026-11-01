import { encryptedArtifactNames } from "./online-backup-set.mjs";
import { opendir, lstat, open } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
const ids = /^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}$/u;
const allowed = new Set([...encryptedArtifactNames, "publication.json", "publication.sig"]);

/** Intended as a fixed forced SSH command under a read-only dedicated identity.
 * No shell parsing/execution, path argument, upload, deletion, port forwarding,
 * signing key access or latest-pointer trust is available through this protocol.
 */
export function parseBackupReadRequest(command) {
  if (command === "list") return { kind: "list", before: null };
  const page = /^list before ([0-9]{8}T[0-9]{6}Z-[a-f0-9]{12})$/u.exec(command ?? "");
  if (page) return { kind: "list", before: page[1] };
  const match = /^get ([0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}) ([a-z.-]+)$/u.exec(command ?? "");
  if (!match || !allowed.has(match[2])) throw new Error("BACKUP_READ_REQUEST_DENIED");
  return { kind: "get", id: match[1], name: match[2] };
}
export async function serveBackupReadRequest({ root, command, output }) {
  const request = parseBackupReadRequest(command);
  const rootStat = await lstat(root); if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("UNSAFE_READER_ROOT");
  if (request.kind === "list") {
    // Bounded newest-first pages support no-delete retention without a 2000-set cliff.
    const names = []; let scanned = 0;
    for await (const entry of await opendir(root)) {
      if (++scanned > 1_000_000) throw new Error("BACKUP_SCAN_LIMIT");
      if (!ids.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink() || (request.before && entry.name >= request.before)) continue;
      names.push(entry.name); names.sort((a,b) => a > b ? -1 : a < b ? 1 : 0);
      if (names.length > 101) names.pop();
    }
    const page = names.slice(0,100);
    output.end(JSON.stringify({ format: "bm-backup-list-v1", sets: page, nextBefore: names.length > 100 ? page.at(-1) : null }) + "\n"); return;
  }
  const directory = join(root, request.id), st = await lstat(directory);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("UNSAFE_SET_DIRECTORY");
  const file = join(directory, request.name), item = await lstat(file);
  if (!item.isFile() || item.isSymbolicLink() || item.size < 1 || item.size > 268_435_456) throw new Error("UNSAFE_READER_ARTIFACT");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await pipeline(handle.createReadStream({ autoClose: false }), output); } finally { await handle.close(); }
}
