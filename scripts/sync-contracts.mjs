import { copyFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(root, "docs/m0/contracts");
const destination = resolve(root, "packages/contracts/src/generated");
const files = ["events.json", "examples.json", "openapi.json", "schemas.json"];

await mkdir(destination, { recursive: true });
for (const file of files) {
  await copyFile(resolve(source, file), resolve(destination, file));
}

console.log(`Synchronized ${files.length} frozen M0 contract files.`);

