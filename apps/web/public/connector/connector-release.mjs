#!/usr/bin/env node
// Offline manual release tool. It neither downloads artifacts nor installs signing trust.
import { createHash, createPublicKey, verify } from "node:crypto";
import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const SUPPORTED_STATE_FORMAT = 1;
export const ROLLBACK_FLOOR = "1.1.0";
const ARTIFACT = "bm-connector.mjs", TRUST = "trusted-release-key.pem", MAX_ARTIFACT = 2000000;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fail = (message) => { throw new Error(`Connector release: ${message}`); };
function exact(value, keys) { return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === [...keys].sort().join(","); }
function version(value) { return typeof value === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(value) && value.split(".").every((part) => Number.isSafeInteger(Number(part))); }
function compare(a, b) { const aa = a.split(".").map(Number), bb = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] < bb[i] ? -1 : 1; return 0; }
function releaseId(value) { if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) fail("invalid release identity"); return value; }
export function canonicalManifest(value) {
  if (!exact(value, ["schema_version", "connector_version", "source_commit", "artifact", "state_format", "minimum_node_major", "rollback_floor"]) || value.schema_version !== 1 || !version(value.connector_version) || !version(value.rollback_floor) || typeof value.source_commit !== "string" || !/^[a-f0-9]{40}$/u.test(value.source_commit) || !Number.isSafeInteger(value.state_format) || value.state_format < 1 || value.state_format > 100 || value.minimum_node_major !== 24 || !exact(value.artifact, ["name", "sha256", "bytes"]) || value.artifact.name !== ARTIFACT || typeof value.artifact.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.artifact.sha256) || !Number.isSafeInteger(value.artifact.bytes) || value.artifact.bytes < 1 || value.artifact.bytes > MAX_ARTIFACT) fail("unsupported or malformed manifest");
  if (compare(value.rollback_floor, ROLLBACK_FLOOR) < 0 || compare(value.connector_version, value.rollback_floor) < 0) fail("unsafe declared rollback floor");
  return Buffer.from(JSON.stringify({ schema_version: 1, connector_version: value.connector_version, source_commit: value.source_commit, artifact: { name: ARTIFACT, sha256: value.artifact.sha256, bytes: value.artifact.bytes }, state_format: value.state_format, minimum_node_major: value.minimum_node_major, rollback_floor: value.rollback_floor }));
}
async function regular(file, max) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > max) fail("a bounded regular file is required");
  return fs.readFile(file);
}
async function directory(dir, create = false) {
  if (!path.isAbsolute(dir)) fail("absolute directory paths are required");
  if (create) await fs.mkdir(dir, { recursive: true, mode: 0o755 });
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail("directory must not be a symbolic link");
  // Parent aliases are resolved once; all following paths are beneath the canonical root.
  return fs.realpath(dir);
}
/** Resolve an absent target through its actual existing directory ancestors without creating anything. */
async function futureDirectory(input) {
  if (typeof input !== "string" || !path.isAbsolute(input)) fail("absolute installation/state paths are required");
  let cursor = path.resolve(input); const missing = [];
  for (;;) {
    let stat;
    try { stat = await fs.lstat(cursor); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = path.dirname(cursor); if (parent === cursor) fail("no existing directory ancestor");
      missing.unshift(path.basename(cursor)); cursor = parent; continue;
    }
    // A symlink/junction ancestor is resolved to its actual directory before appending absent components.
    // Broken links and file ancestors fail closed instead of being treated as an absent root.
    const real = await fs.realpath(cursor);
    if (!(await fs.stat(real)).isDirectory() || !stat.isDirectory() && !stat.isSymbolicLink()) fail("directory ancestor is not a directory");
    if (!missing.length) fail("fresh package preparation refuses an existing target");
    return path.join(real, ...missing);
  }
}
export async function preflightRoots(installDir, stateDir) {
  const install = await futureDirectory(installDir), state = await futureDirectory(stateDir);
  const key = (value) => process.platform === "win32" ? value.toUpperCase() : value;
  const a = key(install), b = key(state), separator = path.sep;
  if (a === b || a.startsWith(`${b}${separator}`) || b.startsWith(`${a}${separator}`)) fail("installation and private state must be distinct canonical roots");
  return { install, state };
}

async function sync(dir) { if (process.platform === "win32") return; const handle = await fs.open(dir, "r"); try { await handle.sync(); } finally { await handle.close(); } }
async function write(file, bytes) { const temp = `${file}.${process.pid}.${Date.now()}.tmp`; const handle = await fs.open(temp, "wx", 0o644); try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); } try { await fs.rename(temp, file); await sync(path.dirname(file)); } finally { await fs.rm(temp, { force: true }); } }
/** Same canonical-state lock as connector1.1; a held listener is never displaced or stolen by age. */
async function lock(dir) { const name = hash(await fs.realpath(dir)), port = 20000 + Number.parseInt(name.slice(0, 8), 16) % 40000; const server = net.createServer((socket) => socket.destroy()); await new Promise((resolve, reject) => { server.once("error", reject); server.listen({ host: "127.0.0.1", port, exclusive: true }, resolve); }); return () => new Promise((resolve) => server.close(resolve)); }
export async function verifyBundle(bundleDir, installDir) {
  const bundle = await directory(bundleDir), root = await directory(installDir);
  const publicKey = createPublicKey(await regular(path.join(root, TRUST), 16000));
  if (publicKey.asymmetricKeyType !== "ed25519") fail("operator-installed Ed25519 trust is required");
  let manifest;
  try { manifest = JSON.parse((await regular(path.join(bundle, "manifest.json"), 16000)).toString("utf8")); } catch { fail("manifest is unreadable"); }
  const canonical = canonicalManifest(manifest), signature = await regular(path.join(bundle, "manifest.sig"), 64);
  if (signature.length !== 64 || !verify(null, canonical, publicKey, signature)) fail("signature is not trusted");
  const artifact = await regular(path.join(bundle, ARTIFACT), MAX_ARTIFACT);
  if (artifact.length !== manifest.artifact.bytes || hash(artifact) !== manifest.artifact.sha256) fail("artifact identity does not match signed manifest");
  const declared = /export const VERSION = "(\d+\.\d+\.\d+)";/u.exec(artifact.toString("utf8"))?.[1];
  if (declared !== manifest.connector_version) fail("artifact version does not match signed manifest");
  return { manifest, artifact, canonical, signature };
}
export async function stageRelease(bundleDir, installDir) {
  const root = await directory(installDir), verified = await verifyBundle(bundleDir, root), id = verified.manifest.artifact.sha256;
  const releases = await directory(path.join(root, "releases"), true), destination = path.join(releases, id);
  try {
    const prior = await verifyBundle(destination, root);
    if (!prior.canonical.equals(verified.canonical)) fail("existing release manifest differs");
    return id;
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const temp = await fs.mkdtemp(path.join(releases, ".staged-"));
  try {
    await write(path.join(temp, ARTIFACT), verified.artifact);
    await write(path.join(temp, "manifest.json"), verified.canonical);
    await write(path.join(temp, "manifest.sig"), verified.signature);
    await sync(temp); await fs.rename(temp, destination); await sync(releases);
  } catch (error) { // Preserve an interrupted staged package for diagnosis, never select it as active.
    throw new Error("Connector release: staging failed; active identity unchanged; preserve staged directory", { cause: error });
  }
  return id;
}
export async function readActive(installDir) {
  try {
    const value = JSON.parse((await regular(path.join(installDir, "active.json"), 1000)).toString("utf8"));
    if (!exact(value, ["schema_version", "current", "previous"]) || value.schema_version !== 1) fail("active pointer is malformed");
    releaseId(value.current); if (value.previous !== null) releaseId(value.previous);
    return value;
  } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
async function stateCompatible(manifest, stateDir) {
  if (manifest.state_format !== SUPPORTED_STATE_FORMAT) fail("state format is unsupported; prepare a reviewed migration and compatible rollback build");
  // Existing1.1 state has device.json/seen.json and BMS1 encrypted spool. No state is changed, moved or deleted here.
  let entries = [];
  try { const spoolDir = path.join(stateDir, "spool"), stat = await fs.lstat(spoolDir); if (!stat.isDirectory() || stat.isSymbolicLink()) fail("spool directory must not be a symbolic link"); entries = await fs.readdir(spoolDir); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (entries.some((name) => name.endsWith(".sealed")) && !entries.includes("key")) fail("retained encrypted spool has no key; recover it before activation");
  for (const name of entries) {
    if (name === "key") { if ((await regular(path.join(stateDir, "spool", name), 32)).length !== 32) fail("spool key is invalid"); continue; }
    if (!/^(config|[a-f0-9]{64})\.sealed$/u.test(name)) fail("unresolved spool evidence prevents activation");
    const source = path.join(stateDir, "spool", name), stat = await fs.lstat(source);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1004096) fail("retained spool is not bounded regular data");
    const file = await fs.open(source, "r");
    try { const header = Buffer.alloc(4); await file.read(header, 0, 4, 0); if (header.toString() !== "BMS1") fail("retained spool format is incompatible"); } finally { await file.close(); }
  }
}
export async function activateRelease(id, installDir, stateDir, rollback = false) {
  releaseId(id);
  const root = await directory(installDir), state = await directory(stateDir);
  if (root === state || root.startsWith(`${state}${path.sep}`) || state.startsWith(`${root}${path.sep}`)) fail("installation and private state must be separate roots");
  const releaseRoot = await lock(root);
  try {
    const releaseState = await lock(state); // Existing connector/run must be STOPPED before pointer changes.
    try {
      const active = await readActive(root), selected = await verifyBundle(path.join(root, "releases", id), root);
      await stateCompatible(selected.manifest, state);
      if (rollback && active?.previous !== id) fail("rollback must select the recorded previous release");
      if (active?.current === id) return active;
      if (active) {
        const current = await verifyBundle(path.join(root, "releases", active.current), root);
        if (current.manifest.state_format !== selected.manifest.state_format) fail("rollback/application state formats are incompatible");
        if (compare(selected.manifest.connector_version, current.manifest.rollback_floor) < 0) fail("selected release is below current rollback floor");
        if (!rollback && compare(selected.manifest.connector_version, current.manifest.connector_version) < 0) fail("downgrade requires the explicit compatible rollback command");
      } else if (rollback) fail("there is no previous release to roll back to");
      const next = { schema_version: 1, current: id, previous: active?.current ?? null };
      await write(path.join(root, "active.json"), JSON.stringify(next));
      return next;
    } finally { await releaseState(); }
  } finally { await releaseRoot(); }
}
/** Hold installation ownership for the complete process lifetime; updater cannot race verification/startup. */
export async function launch(installDir, stateDir) {
  const root = await directory(installDir), state = await directory(stateDir);
  if (root === state || root.startsWith(`${state}${path.sep}`) || state.startsWith(`${root}${path.sep}`)) fail("installation and private state must be separate roots");
  const releaseRoot = await lock(root);
  try {
    const active = await readActive(root); if (!active) fail("no explicitly activated release");
    const selected = await verifyBundle(path.join(root, "releases", active.current), root);
    await stateCompatible(selected.manifest, state);
    if (process.versions.node !== "24.21.0") fail("pinned supported Node24.21.0 is required");
    const connector = await import(pathToFileURL(path.join(root, "releases", active.current, ARTIFACT)).href);
    if (typeof connector.run !== "function") fail("signed artifact has no compatible run entry point");
    await connector.run(state);
  } finally { await releaseRoot(); }
}
async function main(args) {
  const [command, root, value, state] = args;
  if (command === "preflight-roots") { console.log(JSON.stringify(await preflightRoots(root, value))); return; }
  if (command === "verify") { const result = await verifyBundle(value, root); console.log(result.manifest.artifact.sha256); return; }
  if (command === "stage") { console.log(await stageRelease(value, root)); return; }
  if (command === "activate" || command === "rollback") { console.log(JSON.stringify(await activateRelease(value, root, state, command === "rollback"))); return; }
  if (command === "run") { await launch(root, value); return; }
  fail("usage: preflight-roots <absent-install> <absent-state>; verify|stage <absolute-install-root> <absolute-bundle>; activate|rollback <root> <sha256> <absolute-state-root>; run <root> <state>");
}
const direct = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (direct) main(process.argv.slice(2)).catch(() => { console.error("Connector release command failed; preserve candidate/state and inspect locally. No automatic promotion or deletion was attempted."); process.exitCode = 1; });
