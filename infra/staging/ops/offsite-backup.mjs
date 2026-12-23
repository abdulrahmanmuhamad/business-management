import { spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { constants } from "node:fs";
import { appendFile, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { captureOnlineBoundary, validateSnapshotReference } from "./online-backup-boundary.mjs";
import { encryptedProducer } from "./online-capture.mjs";
import { readS3Body } from "./s3-backup-client.mjs";

/**
 * Hourly off-site backup (owner, 23 Dec 2026). The site keeps running while it is made.
 *
 * Every stored photo and document is encrypted and uploaded ONCE, as its own object. Each backup ("set") then holds
 * only the database, the settings and an encrypted list of the files it needs, so an hourly set stays small however
 * many photos there are. Files in the private store never change after they are saved, which is what makes this safe.
 *
 * Three steps, so that no process has more than it needs:
 *   capture  (operations container: database and photos, no internet)   -> encrypted files in the spool folder
 *   publish  (host: internet and the upload key, no database)           -> upload, read back, then mark complete
 *   restore  (recovery computer: read key + the offline age identity)   -> files and a database dump, all checked
 */
const setFormat = "bm-offsite-set-v1", completeFormat = "bm-offsite-complete-v1", manifestFormat = "bm-offsite-manifest-v1";
export const offsiteArtifacts = Object.freeze(["configuration.tar.gz.age", "database.dump.age", "globals.sql.age", "manifest.json.gz.age"]);
export const offsiteTiers = Object.freeze(["hourly", "weekly", "monthly"]);
const setFiles = [...offsiteArtifacts, "publication.json", "publication.sig"];
const setId = /^([0-9]{4})([0-9]{2})([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})Z-[a-f0-9]{12}$/u;
const objectName = /^[a-f0-9]{64}$/u;
const maximumObject = 67_108_864, maximumArtifact = 268_435_456;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const check = (ok, code) => { if (!ok) throw new Error(code); };

/** Opaque name at the provider: it shows neither the customer, the record nor the file's own fingerprint. */
export const offsiteObjectName = item => digest(`bm-offsite-object-v1\n${item.key}\n${item.sha256}\n`);
export function offsiteSetTime(id) {
  const part = setId.exec(id); check(part, "INVALID_SET_ID");
  return Date.parse(`${part[1]}-${part[2]}-${part[3]}T${part[4]}:${part[5]}:${part[6]}Z`);
}

async function syncDirectory(path) { const handle = await open(path, "r"); try { await handle.sync(); } finally { await handle.close(); } }
async function writeDurable(path, bytes) {
  const partial = path + ".partial"; await rm(partial, { force: true });
  const handle = await open(partial, "wx", 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  await rename(partial, path); await syncDirectory(dirname(path));
}
async function eachLimited(items, limit, work) {
  let next = 0, failure;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !failure) { const item = items[next++]; try { await work(item); } catch (error) { failure ??= error; } }
  }));
  if (failure) throw failure;
}

/** Runs age with the bytes on stdin. Nothing secret is on the command line and stderr is not repeated. */
function age(args, input, signal) {
  return new Promise((accept, reject) => {
    const child = spawn("age", args, { stdio: ["pipe", "pipe", "ignore"], signal, killSignal: "SIGKILL" }), chunks = [];
    child.once("error", () => reject(new Error("AGE_FAILED")));
    child.stdin.on("error", () => { /* the exit code below reports it */ });
    child.stdout.on("data", chunk => chunks.push(chunk));
    child.once("close", code => code === 0 ? accept(Buffer.concat(chunks)) : reject(new Error("AGE_FAILED")));
    child.stdin.end(input);
  });
}

/** Reads one original and proves it is exactly what the database says before it is encrypted. */
async function readOriginal(root, item) {
  validateSnapshotReference(item);
  const path = resolve(root, item.key);
  check(path.startsWith(root + sep) && await realpath(path).catch(() => null) === path, "ORIGINAL_MISSING_OR_UNSAFE");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat(); check(info.isFile() && String(info.size) === item.bytes, "ORIGINAL_SIZE_MISMATCH");
    const bytes = await handle.readFile(); check(digest(bytes) === item.sha256, "ORIGINAL_CHANGED");
    return bytes;
  } finally { await handle.close(); }
}

/**
 * Makes one encrypted set in the spool. `known` holds the names already stored off-site; only other files are
 * encrypted. The database snapshot is released before the files are read: they never change and are never removed.
 */
export async function captureOffsiteSet({ client, known, source, recipient, signingKey, configurationRoot, evidenceRoot, spoolRoot, env, signal, concurrency = 2 }) {
  check(/^[a-f0-9]{40}$/u.test(source) && /^age1[a-z0-9]{58}$/u.test(recipient), "OFFSITE_IDENTITY_REQUIRED");
  const key = createPrivateKey(signingKey); check(key.asymmetricKeyType === "ed25519", "SIGNING_KEY_TYPE");
  for (const name of await readdir(configurationRoot)) {
    const text = await readFile(join(configurationRoot, name), "utf8");
    check(!/AGE-SECRET-KEY-1|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/u.test(text), "PRIVATE_KEY_IN_CONFIGURATION");
  }
  const evidence = await realpath(evidenceRoot), objects = join(spoolRoot, "objects"), sets = join(spoolRoot, "sets");
  for (const path of [objects, sets]) await mkdir(path, { recursive: true, mode: 0o700 });
  // An interrupted earlier run can leave an unfinished set; it was never complete, so it is only this folder's scratch.
  for (const name of await readdir(sets)) if (name.startsWith(".")) await rm(join(sets, name), { recursive: true, force: true });
  const building = join(sets, `.building-${process.pid}-${Date.now()}`); await mkdir(building, { mode: 0o700 });
  try {
    const run = (command, args, name) => encryptedProducer({ command, args, output: join(building, name), recipient, env, signal });
    let migrations;
    const boundary = await captureOnlineBoundary({ client, signal, includeCustomerExports: false,
      dumpSnapshot: async snapshot => {
        migrations = (await client.query("SELECT name, checksum FROM bm_migrations.applied ORDER BY name")).rows;
        return run("pg_dump", ["--format=custom", "--no-password", `--snapshot=${snapshot}`], "database.dump.age");
      }, copyObject: async item => ({ ...item }) });
    const instant = Date.parse(boundary.boundary); check(Number.isFinite(instant), "INVALID_CAPTURE_CLOCK");
    const taken = new Date(instant).toISOString(), id = taken.replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z") + "-" + source.slice(0, 12);
    await run("pg_dumpall", ["--globals-only", "--no-password"], "globals.sql.age");
    await run("tar", ["--create", "--gzip", "--directory", configurationRoot, "."], "configuration.tar.gz.age");
    const files = boundary.files.map(item => ({ ...item, object: offsiteObjectName(item) }));
    const waiting = new Set((await readdir(objects)).filter(name => name.endsWith(".age")).map(name => name.slice(0, -4)));
    const missing = files.filter(item => !known.has(item.object) && !waiting.has(item.object));
    await eachLimited(missing, concurrency, async item => {
      const sealed = await age(["--encrypt", "--recipient", recipient], await readOriginal(evidence, item));
      check(sealed.length <= maximumObject, "ENCRYPTED_OBJECT_TOO_LARGE");
      await writeDurable(join(objects, item.object + ".age"), sealed);
    });
    const manifest = gzipSync(JSON.stringify({ format: manifestFormat, id, source, boundary: taken, migrations, database: boundary.database, files }));
    await writeFile(join(building, "manifest.json.gz.age"), await age(["--encrypt", "--recipient", recipient], manifest), { mode: 0o600 });
    const artifacts = [];
    for (const name of offsiteArtifacts) { const bytes = await readFile(join(building, name)); artifacts.push({ name, bytes: bytes.length, sha256: digest(bytes) }); }
    const publication = Buffer.from(JSON.stringify({ format: setFormat, id, source, boundary: taken, fileCount: files.length, artifacts }) + "\n");
    await writeFile(join(building, "publication.json"), publication, { mode: 0o600 });
    await writeFile(join(building, "publication.sig"), sign(null, publication, key), { mode: 0o600 });
    // For the publisher only (never uploaded): which stored files must be off-site before this set may be called complete.
    await writeFile(join(building, "needs.json"), JSON.stringify([...new Set(files.map(item => item.object))]), { mode: 0o600 });
    for (const name of [...setFiles, "needs.json"]) { const handle = await open(join(building, name), "r+"); try { await handle.sync(); } finally { await handle.close(); } }
    await syncDirectory(building); await rename(building, join(sets, id)); await syncDirectory(sets);
    // Only the newest set is ever uploaded, so sets left from hours without internet are not kept (disk space).
    for (const old of await readdir(sets)) if (setId.test(old) && old < id) await rm(join(sets, old), { recursive: true, force: true });
    return { id, boundary: taken, files: files.length, newFiles: missing.length };
  } finally { await rm(building, { recursive: true, force: true }); }
}

export function verifyOffsitePublication({ bytes, signature, publicKey, id }) {
  check(bytes.length <= 65_536 && signature.length === 64, "PUBLICATION_SIZE_INVALID");
  const key = createPublicKey(publicKey); check(key.asymmetricKeyType === "ed25519" && verify(null, bytes, key, signature), "SIGNATURE_INVALID");
  const value = JSON.parse(bytes.toString("utf8"));
  check(value.format === setFormat && value.id === id && setId.test(id) && Number.isFinite(Date.parse(value.boundary)) && Number.isSafeInteger(value.fileCount), "INVALID_PUBLICATION");
  check(JSON.stringify(value.artifacts.map(item => item.name)) === JSON.stringify(offsiteArtifacts) &&
    value.artifacts.every(item => Number.isSafeInteger(item.bytes) && item.bytes > 0 && item.bytes <= maximumArtifact && /^[a-f0-9]{64}$/u.test(item.sha256)), "INCOMPLETE_SET");
  return value;
}

/** What is already stored off-site, one line per file. A half-written last line (power cut) is ignored and uploaded again. */
export async function readStoredObjects(stateRoot) {
  const text = await readFile(join(stateRoot, "objects.ndjson"), "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; });
  const known = new Set();
  for (const line of text.split("\n")) { try { const item = JSON.parse(line); if (objectName.test(item.object) && item.versionId) known.add(item.object); } catch { /* unfinished line */ } }
  return known;
}
const readState = async stateRoot => JSON.parse(await readFile(join(stateRoot, "status.json"), "utf8").catch(error => { if (error.code === "ENOENT") return "{}"; throw error; }));

/** First set of a month is kept as monthly, first of an ISO week as weekly, all others as hourly. */
export function offsiteTier(id, state) {
  const at = new Date(offsiteSetTime(id)), month = at.toISOString().slice(0, 7), monday = new Date(at);
  monday.setUTCDate(at.getUTCDate() - (at.getUTCDay() + 6) % 7);
  const week = monday.toISOString().slice(0, 10);
  return { tier: state.month !== month ? "monthly" : state.week !== week ? "weekly" : "hourly", month, week };
}

/**
 * Uploads what the spool holds. Order matters: files, then the set, then the completion record LAST, each one read back
 * and compared first. Anything interrupted is simply not complete, and the next run carries on where it stopped.
 */
export async function publishOffsiteSet({ s3, spoolRoot, stateRoot, publicKey, concurrency = 6, now = Date.now, pause = ms => new Promise(done => setTimeout(done, ms)) }) {
  const objects = join(spoolRoot, "objects"), sets = join(spoolRoot, "sets");
  const upload = async (key, bytes) => {
    for (let attempt = 1; ; attempt++) {
      try {
        const sha256 = digest(bytes), stored = await s3.putObject(key, { body: bytes, bytes: bytes.length, sha256 });
        const back = await readS3Body(await s3.getObject(key, stored.versionId), bytes.length);
        check(digest(back) === sha256, "READBACK_MISMATCH");
        return stored;
      } catch (error) { if (attempt >= 4) throw error; await pause(1000 * 2 ** attempt); }
    }
  };
  const ids = (await readdir(sets)).filter(name => setId.test(name)).sort(), id = ids.at(-1); check(id, "NO_CAPTURED_SET");
  const directory = join(sets, id), publication = await readFile(join(directory, "publication.json"));
  const envelope = verifyOffsitePublication({ bytes: publication, signature: await readFile(join(directory, "publication.sig")), publicKey, id });
  const known = await readStoredObjects(stateRoot); let uploaded = 0;
  const ledger = join(stateRoot, "objects.ndjson");
  if ((await lstat(ledger).catch(() => null)) && !(await readFile(ledger, "utf8")).endsWith("\n")) await appendFile(ledger, "\n");
  await eachLimited((await readdir(objects)).filter(name => /^[a-f0-9]{64}\.age$/u.test(name)), concurrency, async file => {
    const object = file.slice(0, -4);
    if (!known.has(object)) {
      const stored = await upload(`${s3.prefix}/objects/${object.slice(0, 2)}/${object}.age`, await readFile(join(objects, file)));
      const handle = await open(ledger, "a", 0o600);
      try { await handle.appendFile(JSON.stringify({ object, versionId: stored.versionId, bytes: stored.bytes, sha256: stored.sha256 }) + "\n"); await handle.sync(); } finally { await handle.close(); }
      known.add(object); uploaded++;
    }
    await rm(join(objects, file));
  });
  const needs = JSON.parse(await readFile(join(directory, "needs.json"), "utf8"));
  check(needs.every(name => known.has(name)), "SET_FILES_NOT_ALL_OFFSITE");
  const state = await readState(stateRoot), { tier, month, week } = offsiteTier(id, state), stored = [];
  for (const name of setFiles) {
    const bytes = await readFile(join(directory, name)), signed = envelope.artifacts.find(item => item.name === name);
    check(!signed || signed.bytes === bytes.length && signed.sha256 === digest(bytes), "SPOOL_CHANGED");
    stored.push({ name, ...await upload(`${s3.prefix}/sets/${tier}/${id}/${name}`, bytes) });
  }
  await upload(`${s3.prefix}/complete/${tier}/${id}.json`, Buffer.from(JSON.stringify({ format: completeFormat, id, tier, boundary: envelope.boundary, fileCount: envelope.fileCount, artifacts: stored }) + "\n"));
  const status = { format: "bm-offsite-status-v1", id, tier, boundary: envelope.boundary, verifiedAt: new Date(now()).toISOString(), fileCount: envelope.fileCount, uploadedFiles: uploaded,
    month, week };
  await writeDurable(join(stateRoot, "status.json"), JSON.stringify(status) + "\n");
  // Only encrypted spool copies that are now off-site (or older than the set that is) are removed.
  for (const old of ids) await rm(join(sets, old), { recursive: true, force: true });
  return status;
}

/** Complete sets, oldest first. */
export async function listOffsiteSets(s3) {
  const found = [];
  for (const key of await s3.listKeys("complete/")) {
    const [, tier, id] = /\/complete\/([a-z]+)\/([^/]+)\.json$/u.exec(key) ?? [];
    if (offsiteTiers.includes(tier) && setId.test(id ?? "")) found.push({ id, tier, key, takenAt: new Date(offsiteSetTime(id)).toISOString() });
  }
  return found.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Throws unless a complete set was taken recently enough. Needs only permission to list names. */
export async function checkOffsiteFreshness({ s3, maximumAgeMinutes = 180, now = Date.now }) {
  const newest = (await listOffsiteSets(s3)).at(-1); check(newest, "NO_COMPLETE_OFFSITE_BACKUP");
  const ageMinutes = Math.floor((now() - Date.parse(newest.takenAt)) / 60_000);
  check(ageMinutes >= -5, "OFFSITE_BACKUP_CLOCK"); check(ageMinutes <= maximumAgeMinutes, "OFFSITE_BACKUP_LATE");
  return { id: newest.id, ageMinutes };
}

/**
 * Brings one set back: checks the signature first, then decrypts, then compares every photo and document with the
 * list. Stored files are proven by their content, so a replaced or hidden newer version is skipped for the right one.
 * Running it again continues an interrupted restore.
 */
export async function restoreOffsiteSet({ s3, id, publicKey, identityFile, destinationRoot, concurrency = 6 }) {
  const all = await listOffsiteSets(s3), chosen = id ? all.find(item => item.id === id) : all.at(-1); check(chosen, "OFFSITE_SET_NOT_FOUND");
  const folder = `${s3.prefix}/sets/${chosen.tier}/${chosen.id}/`, open_ = bytes => age(["--decrypt", "--identity", identityFile], bytes);
  const matching = async (key, limit, accept) => {
    const tried = new Set();
    const attempt = async version => { tried.add(version); try { return await accept(await readS3Body(await s3.getObject(key, version), limit)); } catch { return undefined; } };
    const current = await s3.currentVersion(key).catch(() => undefined);
    let value = current === undefined ? undefined : await attempt(current);
    if (value === undefined) for (const version of await s3.listVersions(key)) if (!tried.has(version) && (value = await attempt(version)) !== undefined) break;
    check(value !== undefined, "OFFSITE_OBJECT_NOT_RECOVERABLE"); return value;
  };
  const signature = await matching(folder + "publication.sig", 64, bytes => bytes.length === 64 ? bytes : undefined);
  const envelope = await matching(folder + "publication.json", 65_536, bytes => verifyOffsitePublication({ bytes, signature, publicKey, id: chosen.id }));
  const target = join(destinationRoot, chosen.id), evidence = join(target, "evidence"); await mkdir(evidence, { recursive: true, mode: 0o700 });
  const plain = {};
  for (const item of envelope.artifacts) plain[item.name] = await open_(await matching(folder + item.name, item.bytes, bytes => digest(bytes) === item.sha256 ? bytes : undefined));
  const manifest = JSON.parse(gunzipSync(plain["manifest.json.gz.age"], { maxOutputLength: maximumArtifact }).toString("utf8"));
  check(manifest.format === manifestFormat && manifest.id === envelope.id && manifest.boundary === envelope.boundary && manifest.files.length === envelope.fileCount, "MANIFEST_MISMATCH");
  await writeDurable(join(target, "database.dump"), plain["database.dump.age"]);
  await writeDurable(join(target, "globals.sql"), plain["globals.sql.age"]);
  await writeDurable(join(target, "configuration.tar.gz"), plain["configuration.tar.gz.age"]);
  await writeDurable(join(target, "manifest.json"), JSON.stringify(manifest));
  let restored = 0, already = 0;
  await eachLimited(manifest.files, concurrency, async item => {
    validateSnapshotReference(item); check(item.object === offsiteObjectName(item), "MANIFEST_OBJECT_MISMATCH");
    const path = resolve(evidence, item.key); check(path.startsWith(resolve(evidence) + sep), "PATH_OUTSIDE_ROOT");
    const present = await readFile(path).catch(() => null);
    if (present && digest(present) === item.sha256) { already++; return; }
    const bytes = await matching(`${s3.prefix}/objects/${item.object.slice(0, 2)}/${item.object}.age`, maximumObject, async sealed => {
      const original = await open_(sealed); return String(original.length) === item.bytes && digest(original) === item.sha256 ? original : undefined;
    });
    await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await writeDurable(path, bytes); restored++;
  });
  return { id: chosen.id, boundary: manifest.boundary, source: manifest.source, directory: target, files: manifest.files.length, restored, already,
    migrationHead: manifest.migrations.at(-1)?.name ?? null };
}
