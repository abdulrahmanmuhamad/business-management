import { readFile } from "node:fs/promises";
const manifest = JSON.parse(await readFile(process.argv[2], "utf8"));
if (manifest.encrypted !== true || manifest.format !== "laila26-staging-backup-v1") throw new Error("Unsupported backup manifest.");
for (const artifact of manifest.artifacts) {
  if (!/^[a-z0-9.-]+$/u.test(artifact.name) || !/^[0-9a-f]{64}$/u.test(artifact.sha256)) throw new Error("Unsafe manifest artifact.");
  process.stdout.write(`${artifact.sha256}  ${artifact.name}\n`);
}
