import { createHash } from "node:crypto";
import { opendir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

const root = resolve(process.argv[2] ?? "");
if (!process.argv[2] || !(await stat(root)).isDirectory()) throw new Error("Evidence root must be a directory.");

const files = [];
async function visit(directory) {
  const entries = [];
  for await (const entry of await opendir(directory)) entries.push(entry);
  entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error("Evidence trees may not contain symbolic links.");
    if (entry.isDirectory()) await visit(path);
    else if (entry.isFile()) files.push(path);
    else throw new Error("Evidence trees may contain only regular files and directories.");
  }
}
await visit(root);

const hash = createHash("sha256");
for (const path of files) {
  const name = relative(root, path).split(sep).join("/");
  const content = await readFile(path);
  hash.update(`${Buffer.byteLength(name)}:${name}:${content.length}:`, "utf8");
  hash.update(content);
}
process.stdout.write(`${hash.digest("hex")} ${files.length}\n`);
