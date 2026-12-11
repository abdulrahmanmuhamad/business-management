#!/usr/bin/env node
// Release-operator tool. Keys must come from an approved external signing store, never this repository.
import { createHash, createPrivateKey, sign } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalManifest, ROLLBACK_FLOOR } from "./connector-release.mjs";
export async function buildRelease({ artifactPath, sourceCommit, privateKeyPath, outputDir, rollbackFloor = ROLLBACK_FLOOR, stateFormat = 1 }) {
  for (const value of [artifactPath, privateKeyPath, outputDir]) if (!path.isAbsolute(value)) throw new Error("Absolute release paths are required.");
  for (const file of [artifactPath, privateKeyPath]) { const stat = await fs.lstat(file); if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2000000) throw new Error("Bounded regular release inputs are required."); }
  const artifact = await fs.readFile(artifactPath), connectorVersion = /export const VERSION = "(\d+\.\d+\.\d+)";/u.exec(artifact.toString("utf8"))?.[1];
  const key = createPrivateKey(await fs.readFile(privateKeyPath)); if (key.asymmetricKeyType !== "ed25519") throw new Error("An approved Ed25519 signing key is required.");
  const manifest = { schema_version: 1, connector_version: connectorVersion, source_commit: sourceCommit, artifact: { name: "bm-connector.mjs", sha256: createHash("sha256").update(artifact).digest("hex"), bytes: artifact.length }, state_format: stateFormat, minimum_node_major: 24, rollback_floor: rollbackFloor };
  const canonical = canonicalManifest(manifest), signature = sign(null, canonical, key);
  await fs.mkdir(outputDir, { recursive: false, mode: 0o755 }); // Never replace an existing signed package.
  await fs.writeFile(path.join(outputDir, "bm-connector.mjs"), artifact, { flag: "wx", mode: 0o644 });
  await fs.writeFile(path.join(outputDir, "manifest.json"), canonical, { flag: "wx", mode: 0o644 });
  await fs.writeFile(path.join(outputDir, "manifest.sig"), signature, { flag: "wx", mode: 0o644 });
  return manifest.artifact.sha256;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [artifactPath, sourceCommit, privateKeyPath, outputDir] = process.argv.slice(2);
  buildRelease({ artifactPath, sourceCommit, privateKeyPath, outputDir }).then(console.log).catch(() => { console.error("Release signing failed; preserve output and inspect locally. No keys were printed or installed."); process.exitCode = 1; });
}
