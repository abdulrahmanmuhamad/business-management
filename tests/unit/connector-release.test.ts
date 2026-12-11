import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// Offline service packaging deliberately ships standalone JavaScript.
import { preflightRoots, activateRelease, canonicalManifest, launch, readActive, stageRelease, verifyBundle } from "../../apps/web/public/connector/connector-release.mjs";
// Offline release signing is a standalone operator script.
import { buildRelease } from "../../apps/web/public/connector/build-release.mjs";
// The existing downloadable connector is standalone JavaScript.
import { acquireRunLock, DurableSpool } from "../../apps/web/public/connector/bm-connector.mjs";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });
async function setup() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "bm-release-synthetic-")); roots.push(base);
  const root = path.join(base, "install"), state = path.join(base, "state"); await fs.mkdir(root); await fs.mkdir(state);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519"), key = path.join(base, "test-only-private.pem");
  await fs.writeFile(key, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  await fs.writeFile(path.join(root, "trusted-release-key.pem"), publicKey.export({ type: "spki", format: "pem" }));
  async function bundle(version = "1.1.0", stateFormat = 1, rollbackFloor = "1.1.0") {
    const artifact = path.join(base, `synthetic-${version}-${stateFormat}.mjs`), output = path.join(base, `bundle-${version}-${stateFormat}`);
    await fs.writeFile(artifact, `export const VERSION = "${version}";\nexport async function run() {}\n`);
    const id: string = await buildRelease({ artifactPath: artifact, sourceCommit: "a".repeat(40), privateKeyPath: key, outputDir: output, stateFormat, rollbackFloor });
    return { id, output };
  }
  return { base, root, state, key, privateKey, bundle };
}

describe("operator-trusted signed connector packages", () => {
  it("verifies the signed manifest/artifact and stages immutably without activating it", async () => {
    const test = await setup(), release = await test.bundle();
    expect((await verifyBundle(release.output, test.root)).manifest.connector_version).toBe("1.1.0");
    expect(await stageRelease(release.output, test.root)).toBe(release.id);
    expect(await stageRelease(release.output, test.root)).toBe(release.id);
    expect(await readActive(test.root)).toBeNull();
    expect(await fs.readFile(test.key, "utf8")).toContain("PRIVATE KEY");
    expect((await fs.readdir(path.join(test.root, "releases", release.id))).sort()).toEqual(["bm-connector.mjs", "manifest.json", "manifest.sig"]);
  });

  it("rejects unknown trust, wrong key type, tampered artifact and tampered signature", async () => {
    const test = await setup(), release = await test.bundle(), signature = await fs.readFile(path.join(release.output, "manifest.sig"));
    const other = generateKeyPairSync("ed25519"); await fs.writeFile(path.join(test.root, "trusted-release-key.pem"), other.publicKey.export({ type: "spki", format: "pem" }));
    await expect(verifyBundle(release.output, test.root)).rejects.toThrow(/not trusted/u);
    const own = generateKeyPairSync("rsa", { modulusLength: 2048 }); await fs.writeFile(path.join(test.root, "trusted-release-key.pem"), own.publicKey.export({ type: "spki", format: "pem" }));
    await expect(verifyBundle(release.output, test.root)).rejects.toThrow(/Ed25519/u);
    const trusted = test.privateKey; await fs.writeFile(path.join(test.root, "trusted-release-key.pem"), (await import("node:crypto")).createPublicKey(trusted).export({ type: "spki", format: "pem" }));
    const corrupted = Buffer.from(signature); corrupted[0] = (corrupted[0] ?? 0) ^ 1; await fs.writeFile(path.join(release.output, "manifest.sig"), corrupted);
    await expect(verifyBundle(release.output, test.root)).rejects.toThrow(/not trusted/u);
    await fs.writeFile(path.join(release.output, "manifest.sig"), signature);
    await fs.appendFile(path.join(release.output, "bm-connector.mjs"), "// tampered");
    await expect(verifyBundle(release.output, test.root)).rejects.toThrow(/artifact identity/u);
  });

  it("refuses unknown manifest fields/schema, unsafe paths and artifact symlinks", async () => {
    const test = await setup(), release = await test.bundle(), manifest = JSON.parse(await fs.readFile(path.join(release.output, "manifest.json"), "utf8")) as Record<string, unknown>;
    expect(() => canonicalManifest({ ...manifest, schema_version: 2 })).toThrow();
    expect(() => canonicalManifest({ ...manifest, executable: "malicious.exe" })).toThrow();
    expect(() => canonicalManifest({ ...manifest, artifact: { name: "../../outside", sha256: "a".repeat(64), bytes: 1 } })).toThrow();
    await expect(activateRelease("../../outside", test.root, test.state)).rejects.toThrow(/identity/u);
    await fs.rename(path.join(release.output, "bm-connector.mjs"), path.join(test.base, "outside.mjs"));
    await fs.symlink(path.join(test.base, "outside.mjs"), path.join(release.output, "bm-connector.mjs"));
    await expect(verifyBundle(release.output, test.root)).rejects.toThrow(/regular/u);
  });

  it("activates/rolls back only compatible signed identities while preserving original key, receipts and encrypted pending capture", async () => {
    const test = await setup(), first = await test.bundle(), next = await test.bundle("1.2.0");
    await fs.writeFile(path.join(test.state, "device.json"), '{"token":"synthetic-private-device-token"}');
    await fs.writeFile(path.join(test.state, "seen.json"), '{"files":{"one.xml":"content:original"}}');
    const spool = await DurableSpool.open(path.join(test.state, "spool"), { server: "https://example.invalid", device_id: "device", connection_id: "connection" });
    await spool.put({ key: "pending.xml", fingerprint: "content:pending", content: "<NAXML-POSJournal/>", captured_at: "2026-12-10T00:00:00.000Z" });
    const fingerprint = async () => {
      const files = ["device.json", "seen.json", ...((await fs.readdir(path.join(test.state, "spool"))).map((name) => path.join("spool", name)))];
      const result: Record<string, string> = {}; for (const file of files) result[file] = createHash("sha256").update(await fs.readFile(path.join(test.state, file))).digest("hex"); return result;
    };
    const original = await fingerprint();
    await stageRelease(first.output, test.root); await stageRelease(next.output, test.root);
    await activateRelease(first.id, test.root, test.state); await activateRelease(next.id, test.root, test.state);
    expect((await readActive(test.root)).current).toBe(next.id);
    await expect(activateRelease(first.id, test.root, test.state)).rejects.toThrow(/explicit compatible rollback/u);
    await activateRelease(first.id, test.root, test.state, true);
    expect((await readActive(test.root)).current).toBe(first.id); expect(await fingerprint()).toEqual(original);
    expect(await spool.entries()).toHaveLength(1);
  });

  it("refuses incompatible state, unsafe downgrade floor and unrecorded rollback without changing active source", async () => {
    const test = await setup(), initial = await test.bundle(), incompatible = await test.bundle("1.2.0", 2), guarded = await test.bundle("1.3.0", 1, "1.2.0");
    for (const release of [initial, incompatible, guarded]) await stageRelease(release.output, test.root);
    await activateRelease(initial.id, test.root, test.state);
    await expect(activateRelease(incompatible.id, test.root, test.state)).rejects.toThrow(/state format/u);
    expect((await readActive(test.root)).current).toBe(initial.id);
    await expect(activateRelease(guarded.id, test.root, test.state, true)).rejects.toThrow(/recorded previous/u);
    await activateRelease(guarded.id, test.root, test.state);
    await expect(activateRelease(initial.id, test.root, test.state, true)).rejects.toThrow(/rollback floor/u);
    expect((await readActive(test.root)).current).toBe(guarded.id);
  });

  it("fences activation while the connector owns its state and ignores interrupted staging/pointer temporary files", async () => {
    const test = await setup(), initial = await test.bundle(), next = await test.bundle("1.2.0");
    await stageRelease(initial.output, test.root); await stageRelease(next.output, test.root);
    await activateRelease(initial.id, test.root, test.state);
    const release = await acquireRunLock(test.state);
    try { await expect(activateRelease(next.id, test.root, test.state)).rejects.toThrow(); } finally { await release(); }
    await fs.mkdir(path.join(test.root, "releases", ".staged-interrupted")); await fs.writeFile(path.join(test.root, "active.json.interrupted.tmp"), '{"current":"uncommitted"}');
    expect((await readActive(test.root)).current).toBe(initial.id);
    await activateRelease(next.id, test.root, test.state); expect((await readActive(test.root)).current).toBe(next.id);
    expect(await fs.readFile(path.join(test.root, "active.json.interrupted.tmp"), "utf8")).toContain("uncommitted");
  });

  it("does not execute a tampered signed installation and never resolves staged files automatically", async () => {
    const test = await setup(), release = await test.bundle(); await stageRelease(release.output, test.root);
    await expect(launch(test.root, test.state)).rejects.toThrow(/no explicitly activated/u);
    await activateRelease(release.id, test.root, test.state);
    await fs.appendFile(path.join(test.root, "releases", release.id, "bm-connector.mjs"), "throw new Error('never run');");
    await expect(launch(test.root, test.state)).rejects.toThrow(/artifact identity/u);
  });

  it("canonical signature covers source identity and state compatibility metadata", async () => {
    const test = await setup(), release = await test.bundle(), manifest = JSON.parse(await fs.readFile(path.join(release.output, "manifest.json"), "utf8")) as Record<string, unknown>;
    await fs.writeFile(path.join(release.output, "manifest.json"), JSON.stringify({ ...manifest, source_commit: "b".repeat(40) }));
    await expect(verifyBundle(release.output, test.root)).rejects.toThrow(/not trusted/u);
    const unsafe = { ...manifest, connector_version: "1.0.0", rollback_floor: "1.0.0" };
    expect(() => canonicalManifest(unsafe)).toThrow(/rollback floor/u);
    expect(() => sign(null, canonicalManifest({ ...manifest, state_format: 2 }), test.privateKey)).not.toThrow();
  });
});


it("retains the committed active identity after a real updater process is killed immediately before pointer replacement", async () => {
  const test = await setup(), initial = await test.bundle(), next = await test.bundle("1.2.0");
  await stageRelease(initial.output, test.root); await stageRelease(next.output, test.root);
  await activateRelease(initial.id, test.root, test.state);
  const runner = path.join(test.base, "kill-before-pointer.mjs");
  const moduleUrl = pathToFileURL(path.resolve("apps/web/public/connector/connector-release.mjs")).href;
  await fs.writeFile(runner, `
    import { promises as fs } from "node:fs";
    import { activateRelease } from ${JSON.stringify(moduleUrl)};
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (to.endsWith("active.json")) { process.send("pointer-write-flushed"); await new Promise(() => {}); }
      return rename(from, to);
    };
    await activateRelease(process.argv[2], process.argv[3], process.argv[4]);
  `);
  const child = spawn(process.execPath, [runner, next.id, test.root, test.state], { stdio: ["ignore", "ignore", "ignore", "ipc"], env: { PATH: process.env.PATH } });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Synthetic fault checkpoint not reached")), 3000);
      child.once("message", () => { clearTimeout(timer); resolve(); });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error("Updater exited before fault checkpoint")); });
    });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve())); child.kill("SIGKILL"); await exited;
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
  expect((await readActive(test.root)).current).toBe(initial.id);
  expect((await fs.readdir(test.root)).some((name) => name.startsWith("active.json.") && name.endsWith(".tmp"))).toBe(true);
  await activateRelease(next.id, test.root, test.state); expect((await readActive(test.root)).current).toBe(next.id);
});

it("refuses symlinked spool directories and invalid active pointers without choosing a fallback", async () => {
  const test = await setup(), initial = await test.bundle(); await stageRelease(initial.output, test.root);
  const outside = path.join(test.base, "unrelated"); await fs.mkdir(outside); await fs.symlink(outside, path.join(test.state, "spool"));
  await expect(activateRelease(initial.id, test.root, test.state)).rejects.toThrow(/symbolic link/u);
  expect(await readActive(test.root)).toBeNull();
  await fs.writeFile(path.join(test.root, "active.json"), '{"schema_version":1,"current":"../../outside","previous":null}');
  await expect(readActive(test.root)).rejects.toThrow(/identity/u);
});


it("rejects lexical and symlink-parent aliases before any installation/state mutation", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "bm-release-preflight-")); roots.push(base);
  const install = path.join(base, "install"), alias = `${base}/./install`;
  const before = await fs.stat(base);
  await expect(preflightRoots(install, alias)).rejects.toThrow(/distinct canonical/u);
  expect(await fs.readdir(base)).toEqual([]);
  const after = await fs.stat(base); expect(after.uid).toBe(before.uid); expect(after.gid).toBe(before.gid); expect(after.mode).toBe(before.mode);
  const actual = path.join(base, "actual"), link = path.join(base, "alias"); await fs.mkdir(actual); await fs.symlink(actual, link);
  const actualBefore = await fs.stat(actual);
  await expect(preflightRoots(path.join(actual, "new-install"), path.join(link, "new-install"))).rejects.toThrow(/distinct canonical/u);
  await expect(preflightRoots(path.join(actual, "new-install"), path.join(link, "new-install", "private-state"))).rejects.toThrow(/distinct canonical/u);
  expect(await fs.readdir(actual)).toEqual([]);
  const actualAfter = await fs.stat(actual); expect(actualAfter.uid).toBe(actualBefore.uid); expect(actualAfter.gid).toBe(actualBefore.gid); expect(actualAfter.mode).toBe(actualBefore.mode);
  expect(await preflightRoots(path.join(link, "new-install"), path.join(base, "new-state"))).toEqual({ install: path.join(actual, "new-install"), state: path.join(base, "new-state") });
  expect(await fs.readdir(actual)).toEqual([]);
});

it("refuses coerced source-commit or artifact-digest arrays in the signed manifest contract", async () => {
  const test = await setup(), release = await test.bundle();
  const manifest = JSON.parse(await fs.readFile(path.join(release.output, "manifest.json"), "utf8")) as { source_commit: string; artifact: { sha256: string } };
  expect(() => canonicalManifest({ ...manifest, source_commit: [manifest.source_commit] })).toThrow(/malformed/u);
  expect(() => canonicalManifest({ ...manifest, artifact: { ...manifest.artifact, sha256: [manifest.artifact.sha256] } })).toThrow(/malformed/u);
});
