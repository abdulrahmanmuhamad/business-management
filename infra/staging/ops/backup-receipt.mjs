// Audit OPS-03. `write <root> <receipts> <set>` records that a backup set passed verification.
// `fresh <root> <receipts> <maxAgeSeconds>` exits 0 only when a complete set with a matching receipt is younger than
// the limit. Age comes from the set's own UTC name, not the folder's modified time (which a partial or touched
// folder also changes).
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const [mode, rootArg, receiptsArg, extra] = process.argv.slice(2);
const setName = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[0-9a-f]{12}$/u;
const artifacts = ["database.dump.age", "manifest.json.age", "private-evidence.tar.gz.age"];
if (!rootArg || !receiptsArg) { console.error("Usage: backup-receipt.mjs write|fresh <root> <receipts> <set|maxAgeSeconds>"); process.exit(2); }
const root = resolve(rootArg); const receipts = resolve(receiptsArg);

function instant(name) {
  const m = setName.exec(name); if (!m) return null;
  const at = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return new Date(at).toISOString().replace(/[-:]/gu, "").replace(".000", "") === name.slice(0, 16) ? at : null;
}
async function complete(name) {
  try { return (await readdir(join(root, name))).sort().join("\n") === artifacts.join("\n"); } catch { return false; }
}
async function manifestDigest(name) {
  return createHash("sha256").update(await readFile(join(root, name, "manifest.json.age"))).digest("hex");
}

if (mode === "write") {
  const name = extra ?? "";
  if (instant(name) === null || !(await complete(name))) { console.error("Backup set is not a complete set."); process.exit(1); }
  await mkdir(receipts, { recursive: true, mode: 0o700 });
  const body = JSON.stringify({ format: "bm-backup-verified-v1", backup_set: name, manifest_sha256: await manifestDigest(name), verified_at: new Date().toISOString() });
  const tmp = join(receipts, `.${name}.tmp`);
  await writeFile(tmp, `${body}\n`, { mode: 0o600 }); await rename(tmp, join(receipts, `${name}.verified`));
  console.log(`Backup verification receipt recorded: ${name}`);
} else if (mode === "fresh") {
  const limit = Number(extra); if (!Number.isInteger(limit) || limit <= 0) { console.error("Max age must be whole seconds."); process.exit(2); }
  const now = Date.now();
  let names = [];
  try { if ((await stat(root)).isDirectory()) names = await readdir(root); } catch { names = []; }
  const candidates = names.map((name) => ({ name, at: instant(name) }))
    .filter((c) => c.at !== null && c.at <= now + 300_000).sort((a, b) => b.at - a.at);
  for (const { name, at } of candidates) {
    if (!(await complete(name))) continue;
    let receipt;
    try { receipt = JSON.parse(await readFile(join(receipts, `${name}.verified`), "utf8")); } catch { continue; }
    if (receipt?.format !== "bm-backup-verified-v1" || receipt.backup_set !== name || receipt.manifest_sha256 !== await manifestDigest(name)) continue;
    const age = Math.max(0, Math.floor((now - at) / 1000));
    if (age > limit) { console.error(`Newest verified backup ${name} is ${age}s old (limit ${limit}s).`); process.exit(1); }
    console.log(`Newest verified backup ${name} is ${age}s old.`); process.exit(0);
  }
  console.error("No complete, verified backup set was found."); process.exit(1);
} else { console.error("Mode must be write or fresh."); process.exit(2); }
