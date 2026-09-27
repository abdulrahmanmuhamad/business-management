import { readFile } from "node:fs/promises";

const manifest = JSON.parse(await readFile(process.argv[2], "utf8"));
const evidence = manifest.evidence_tree;
if (manifest.format !== "laila26-staging-backup-v1" ||
    !evidence || !/^[0-9a-f]{64}$/u.test(evidence.sha256) ||
    !Number.isSafeInteger(evidence.file_count) || evidence.file_count < 0) {
  throw new Error("Backup manifest has no valid evidence-tree identity.");
}
process.stdout.write(`${evidence.sha256} ${evidence.file_count}\n`);
