import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

/** Current release identity comes from this exact source inventory. Migration
 * checksums/content remain independently verified by the existing runner.
 * Pre-program historical approval lists are not broadened by this helper.
 */
export function sourceMigrationInventory(directory = new URL("../../../packages/database/migrations/", import.meta.url)) {
  const entries = readdirSync(directory, { withFileTypes: true }).filter(item => /^\d{3}_[a-z0-9_]+\.sql$/u.test(item.name));
  if (entries.some(item => !item.isFile() || item.isSymbolicLink())) throw new Error("SOURCE_MIGRATION_INVENTORY_INVALID");
  const files = entries.map(item => item.name).sort();
  if (files.length < 1 || files.some((name, index) => Number(name.slice(0, 3)) !== index + 1)) throw new Error("SOURCE_MIGRATION_INVENTORY_INVALID");
  return Object.freeze({ head: files.at(-1), files: Object.freeze(files), count: files.length });
}

export function isProgramMigrationHead(name, { olderOnly = false } = {}) {
  const inventory = sourceMigrationInventory();
  return typeof name === "string" && Number(name.slice(0, 3)) >= 246 && inventory.files.includes(name) && (!olderOnly || name !== inventory.head);
}

export function verifyGitMigrationInventory(repositoryRoot) {
  const actual = sourceMigrationInventory(resolve(repositoryRoot, "packages/database/migrations"));
  const tracked = execFileSync("git", ["-C", repositoryRoot, "ls-tree", "-r", "--name-only", "HEAD", "--", "packages/database/migrations"], { encoding: "utf8" })
    .trim().split("\n").filter(path => /^packages\/database\/migrations\/\d{3}_[a-z0-9_]+\.sql$/u.test(path)).map(path => path.slice("packages/database/migrations/".length)).sort();
  if (JSON.stringify(tracked) !== JSON.stringify(actual.files)) throw new Error("MIGRATION_INVENTORY_NOT_IN_APPROVED_HEAD");
  return actual;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv[2] === "head" && process.argv.length === 3) console.log(sourceMigrationInventory().head);
  else if (process.argv[2] === "verify-git" && process.argv.length === 4) verifyGitMigrationInventory(process.argv[3]);
  else if (["program-head", "historical-program-head"].includes(process.argv[2]) && process.argv.length === 4) {
    if (!isProgramMigrationHead(process.argv[3], { olderOnly: process.argv[2] === "historical-program-head" })) process.exitCode = 1;
  } else throw new Error("INVALID_MIGRATION_INVENTORY_COMMAND");
}
