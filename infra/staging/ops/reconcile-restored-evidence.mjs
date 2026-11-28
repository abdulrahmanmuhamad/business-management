import { createHash } from "node:crypto";
import { readFile, readdir, lstat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import pg from "pg";
const root = resolve(process.argv[2] ?? "");
const pool = new pg.Pool({ max: 1 });
const result = await pool.query("SELECT storage_provider, storage_key, byte_size, checksum_sha256 FROM bm.evidence_object_versions ORDER BY storage_key");
// Documents (migration 148) keep their files in the same private store.
const documents = (await pool.query("SELECT to_regclass('bm.document_objects') IS NOT NULL AS present")).rows[0]?.present === true
  ? (await pool.query("SELECT 'local-private' AS storage_provider, storage_key, byte_size, checksum_sha256 FROM bm.document_objects ORDER BY storage_key")).rows : [];
await pool.end();
const expected = new Map();
for (const row of [...result.rows, ...documents]) {
  if (row.storage_provider !== "local-private" || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(row.storage_key) || row.storage_key.includes("..")) throw new Error("Restored evidence reference is incompatible.");
  expected.set(row.storage_key, { size: Number(row.byte_size), sha: row.checksum_sha256 });
}
const actual = new Map();
async function visit(dir) { for (const entry of await readdir(dir, { withFileTypes: true })) { const path = join(dir, entry.name); if (entry.isSymbolicLink()) throw new Error("Restored evidence contains a symbolic link."); if (entry.isDirectory()) await visit(path); else if (entry.isFile()) actual.set(relative(root, path).split(sep).join("/"), path); else throw new Error("Restored evidence contains an unsupported entry."); } }
await visit(root);
// Say what differs (counts and key shapes only; ids are replaced), so a failed drill can be fixed.
const shape = (key) => key.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, "<id>").replace(/\d+/gu, "<n>");
const tally = (keys) => Object.entries(keys.reduce((all, key) => ({ ...all, [shape(key)]: (all[shape(key)] ?? 0) + 1 }), {})).map(([k, n]) => `${n} × ${k}`).join("; ");
const missing = [...expected.keys()].filter((key) => !actual.has(key)), extra = [...actual.keys()].filter((key) => !expected.has(key));
if (missing.length > 0 || extra.length > 0) {
  console.error(`Restored files: ${actual.size}; database references: ${expected.size}; referenced but missing: ${missing.length}; present but not referenced: ${extra.length}.`);
  if (missing.length > 0) console.error(`Missing by shape: ${tally(missing)}`);
  if (extra.length > 0) console.error(`Not referenced by shape: ${tally(extra)}`);
  throw new Error("Restored evidence inventory does not match authoritative database references.");
}
for (const [key, identity] of expected) {
  const path = actual.get(key); if (!path) throw new Error("Required restored evidence is missing.");
  const info = await lstat(path); const content = await readFile(path);
  if (info.size !== identity.size || createHash("sha256").update(content).digest("hex") !== identity.sha) throw new Error("Restored evidence identity mismatch.");
}
console.log(`Restored evidence reconciliation passed (${expected.size} authoritative objects).`);
