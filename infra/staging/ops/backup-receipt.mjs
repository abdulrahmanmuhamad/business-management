// Audit OPS-03, post-#227 audit F12. `write <root> <receipts> <set>` records that a backup set passed verification:
// the set's name and, for each of its three encrypted files, the exact name, length and SHA-256 (receipt v2).
// `fresh <root> <receipts> <maxAgeSeconds>` exits 0 only when the newest set with a matching v2 receipt still has
// exactly those three regular files with exactly those lengths and hashes, and is younger than the limit. A file that
// was emptied, cut short, changed (even at the same size), replaced by a link, or joined by another file no longer
// counts. Age comes from the set's own UTC name, not the folder's modified time. A v1 receipt (manifest hash only) no
// longer counts: the next verified backup (every deploy and the daily timer) writes a v2 one.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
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

/** The set's three files as they are now: name, length and SHA-256 (streamed), or null when the set is not exactly them. */
async function measure(name) {
  try {
    const dir = join(root, name);
    const dirInfo = await lstat(dir);
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return null;
    if ((await readdir(dir)).sort().join("\n") !== artifacts.join("\n")) return null;
    const out = [];
    for (const file of artifacts) {
      const path = join(dir, file);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size === 0) return null;
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      out.push({ name: file, bytes: info.size, sha256: hash.digest("hex") });
    }
    return out;
  } catch { return null; }
}

if (mode === "write") {
  const name = extra ?? "";
  const files = instant(name) === null ? null : await measure(name);
  if (files === null) { console.error("Backup set is not a complete set."); process.exit(1); }
  await mkdir(receipts, { recursive: true, mode: 0o700 });
  const body = JSON.stringify({ format: "bm-backup-verified-v2", backup_set: name, artifacts: files, verified_at: new Date().toISOString() });
  const tmp = join(receipts, `.${name}.tmp`);
  await writeFile(tmp, `${body}\n`, { mode: 0o600 }); await rename(tmp, join(receipts, `${name}.verified`));
  console.log(`Backup verification receipt recorded: ${name}`);
} else if (mode === "fresh") {
  const limit = Number(extra); if (!Number.isInteger(limit) || limit <= 0) { console.error("Max age must be whole seconds."); process.exit(2); }
  const now = Date.now();
  let names = [];
  try { if ((await stat(root)).isDirectory()) names = await readdir(root); } catch { names = []; }
  // Post-#240 audit follow-up (OPS-03): a set named after now was captured under a wrong clock, so its age cannot be
  // known. It does not count (it used to, up to 5 minutes ahead, with its age reported as zero).
  const candidates = names.map((name) => ({ name, at: instant(name) }))
    .filter((c) => c.at !== null && c.at <= now).sort((a, b) => b.at - a.at);
  for (const { name, at } of candidates) {
    let receipt;
    try { receipt = JSON.parse(await readFile(join(receipts, `${name}.verified`), "utf8")); } catch { continue; }
    if (receipt?.format !== "bm-backup-verified-v2" || receipt.backup_set !== name || !Array.isArray(receipt.artifacts)) continue;
    const files = await measure(name);
    if (files === null || JSON.stringify(files) !== JSON.stringify(receipt.artifacts)) {
      console.error(`Backup set ${name} no longer matches its verification receipt; it does not count.`);
      continue;
    }
    const verifiedAt = Date.parse(String(receipt.verified_at));
    if (!Number.isFinite(verifiedAt) || verifiedAt > now || verifiedAt < at) {
      console.error(`Backup set ${name} has a verification time that cannot be right; it does not count.`);
      continue;
    }
    const age = Math.floor((now - at) / 1000);
    const verified = Math.floor((now - verifiedAt) / 1000);
    if (age > limit) { console.error(`Newest verified backup ${name} is ${age}s old (limit ${limit}s).`); process.exit(1); }
    console.log(`Newest verified backup ${name} is ${age}s old (captured), verified ${verified}s ago; no off-host copy is checked here.`); process.exit(0);
  }
  console.error("No complete, verified backup set was found."); process.exit(1);
} else { console.error("Mode must be write or fresh."); process.exit(2); }
