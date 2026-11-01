import { serveBackupReadRequest } from "./backup-read-protocol.mjs";
import { isAbsolute } from "node:path";
const root = process.argv[2];
try {
  if (!root || !isAbsolute(root)) throw new Error("READER_ROOT_REQUIRED");
  await serveBackupReadRequest({ root, command: process.env.SSH_ORIGINAL_COMMAND, output: process.stdout });
} catch {
  // Neither command content, paths nor exception details enter remote logs.
  process.stderr.write("Backup read denied or unavailable.\n"); process.exitCode = 1;
}
