import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rm, statfs, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { captureOnlineBoundary, copySnapshotObject } from "./online-backup-boundary.mjs";
import { publishSealedSet } from "./online-backup-set.mjs";

const maximum = 268_435_456;
const stableJSON = value => JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);

async function postgresConfiguration(client) {
  const files = (await client.query(`SELECT DISTINCT path FROM (
    SELECT sourcefile AS path FROM pg_file_settings
    UNION SELECT file_name FROM pg_hba_file_rules
    UNION SELECT file_name FROM pg_ident_file_mappings
    UNION SELECT current_setting('config_file')
    UNION SELECT current_setting('hba_file')
    UNION SELECT current_setting('ident_file')) f WHERE path IS NOT NULL ORDER BY path`)).rows;
  if (files.length < 1 || files.length > 100) throw new Error("POSTGRES_CONFIGURATION_INVENTORY_INVALID");
  const out = [];
  for (const { path } of files) {
    if (typeof path !== "string" || path.length > 4096 || /[\r\n\0]/u.test(path)) throw new Error("POSTGRES_CONFIGURATION_PATH_INVALID");
    const value = (await client.query("SELECT pg_read_file($1,0,1048577) AS content", [path])).rows[0]?.content;
    if (typeof value !== "string" || Buffer.byteLength(value) > 1_048_576) throw new Error("POSTGRES_CONFIGURATION_SIZE_LIMIT");
    out.push({ originalPath: path, content: value });
  }
  return out;
}

/** Trusted read-only configuration trees only; no symlinks, devices or secrets in
 * output/logs. Hash before and after capture in the same host lifecycle lock.
 */
export async function configurationDigest(roots) {
  const hash = createHash("sha256"); let bytes = 0;
  async function visit(path, label) {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error("UNSAFE_CONFIGURATION_TREE");
    if (info.isDirectory()) {
      for (const name of (await readdir(path)).sort()) await visit(join(path, name), `${label}/${name}`);
    } else if (info.isFile()) {
      if ((bytes += info.size) > maximum) throw new Error("CONFIGURATION_SIZE_LIMIT");
      const data = await readFile(path); hash.update(`${Buffer.byteLength(label)}:${label}:${data.length}:`); hash.update(data);
    } else throw new Error("UNSAFE_CONFIGURATION_TREE");
  }
  for (const [label, path] of Object.entries(roots).sort(([a], [b]) => a < b ? -1 : 1)) await visit(path, label);
  return hash.digest("hex");
}

function childCompleted(child) {
  return new Promise((resolvePromise, reject) => {
    child.once("error", () => reject(new Error("ENCRYPTED_PRODUCER_FAILED")));
    child.once("exit", code => code === 0 ? resolvePromise() : reject(new Error("ENCRYPTED_PRODUCER_FAILED")));
  });
}

/** Streams producers directly through age; bounds ciphertext and suppresses raw
 * child stderr so credentials, report contents and server details cannot leak.
 */
export async function encryptedProducer({ command, args, output, recipient, env, signal }) {
  const outputHandle = await open(output, "wx", 0o600), hash = createHash("sha256"); let bytes = 0;
  const producer = spawn(command, args, { env, signal, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
  const encryptor = spawn("age", ["--encrypt", "--recipient", recipient], { env, signal, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "ignore"] });
  const producerDone = childCompleted(producer), encryptorDone = childCompleted(encryptor);
  const writeCiphertext = async () => {
    for await (const chunk of encryptor.stdout) {
      bytes += chunk.length; if (bytes > maximum) throw new Error("ARTIFACT_SIZE_LIMIT"); hash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await outputHandle.write(chunk, offset); if (bytesWritten < 1) throw new Error("ARTIFACT_WRITE_STALLED"); offset += bytesWritten;
      }
    }
  };
  try {
    await Promise.all([producerDone, encryptorDone, pipeline(producer.stdout, encryptor.stdin), writeCiphertext()]);
    if (bytes < 1) throw new Error("EMPTY_ENCRYPTED_ARTIFACT");
    await outputHandle.sync(); return { bytes, sha256: hash.digest("hex") };
  } finally { producer.kill("SIGKILL"); encryptor.kill("SIGKILL"); await outputHandle.close(); }
}

/** Actual online capture supervisor. Requires private tmpfs and read-only mounts;
 * host wrapper retains the shared lifecycle lock without pausing web/worker.
 * Signing occurs only after every producer, checksum and control-plane recheck.
 * This publishes locally; acceptance advances only on the independent receiver.
 */
export async function captureEncryptedOnlineSet({ client, source, recipient, signingKey, configurationRoot,
  runtimeIdentityFile, evidenceRoot, publicationRoot, scratchRoot, env, signal, readOnlyGroupId, encrypt = encryptedProducer,
  copyObject = copySnapshotObject, requireTmpfs = true }) {
  if (!/^[a-f0-9]{40}$/u.test(source) || !/^age1[a-z0-9]{58}$/u.test(recipient)) throw new Error("ONLINE_CAPTURE_IDENTITY_REQUIRED");
  if (requireTmpfs && (process.platform !== "linux" || Number((await statfs(scratchRoot)).type) !== 0x01021994)) throw new Error("PRIVATE_TMPFS_REQUIRED");
  for (const path of [configurationRoot, evidenceRoot, publicationRoot, scratchRoot]) {
    if (!path || resolve(path) !== path || !(await lstat(path)).isDirectory() || (await lstat(path)).isSymbolicLink()) throw new Error("UNSAFE_CAPTURE_ROOT");
  }
  const configurationNames = ["Caddyfile", "release.env", "staging.deployment.env", "staging.env"];
  if ((await readdir(configurationRoot)).sort().join("\n") !== configurationNames.sort().join("\n")) throw new Error("CURATED_CONFIGURATION_REQUIRED");
  for (const name of configurationNames) {
    const bytes = await readFile(join(configurationRoot, name), "utf8");
    if (/AGE-SECRET-KEY-1|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/u.test(bytes)) throw new Error("OFFLINE_OR_SIGNING_IDENTITY_IN_CONFIGURATION");
  }
  const configuration = { application: configurationRoot, runtime: runtimeIdentityFile };
  const before = await configurationDigest(configuration);
  const postgresBefore = await postgresConfiguration(client);
  const runtime = JSON.parse(await readFile(runtimeIdentityFile, "utf8"));
  if (runtime.format !== "bm-recovery-runtime-v1" || runtime.source !== source || !["web", "worker", "ops", "postgres", "caddy"].every(name => /^.+@sha256:[a-f0-9]{64}$/u.test(runtime.images?.[name] ?? ""))) throw new Error("RUNTIME_IMAGE_IDENTITIES_REQUIRED");
  const scratch = await mkdtemp(join(scratchRoot, "capture-"));
  const sealed = await mkdtemp(join(publicationRoot, ".capture-"));
  let published = false;
  try {
    const copiedEvidence = join(scratch, "evidence"); await mkdir(copiedEvidence, { mode: 0o700 });
    const postgresConfigurationRoot = join(scratch, "postgres"); await mkdir(postgresConfigurationRoot, { mode: 0o700 });
    for (const [index, item] of postgresBefore.entries()) await writeFile(join(postgresConfigurationRoot, `configuration-${index}.conf`), item.content, { mode: 0o600, flag: "wx" });
    await writeFile(join(postgresConfigurationRoot, "inventory.json"), stableJSON(postgresBefore.map(({ originalPath }, index) => ({ originalPath, file: `configuration-${index}.conf` }))), { mode: 0o600, flag: "wx" });
    const run = (command, args, name) => encrypt({ command, args, output: join(sealed, name), recipient, env, signal });
    let migrationIdentity;
    const boundary = await captureOnlineBoundary({ client, signal,
      dumpSnapshot: async snapshot => {
        migrationIdentity = (await client.query("SELECT name, checksum FROM bm_migrations.applied ORDER BY name")).rows;
        return run("pg_dump", ["--format=custom", "--no-password", `--snapshot=${snapshot}`], "database.dump.age");
      }, copyObject: item => copyObject(evidenceRoot, copiedEvidence, item, { signal }) });
    const instant = Date.parse(boundary.boundary);
    if (!Number.isFinite(instant)) throw new Error("INVALID_CAPTURE_CLOCK");
    const canonicalBoundary = new Date(instant).toISOString(), id = canonicalBoundary.replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z") + "-" + source.slice(0, 12);
    await run("tar", ["--create", "--gzip", "--directory", copiedEvidence, "."], "private-evidence.tar.gz.age");
    await run("pg_dumpall", ["--globals-only", "--no-password"], "globals.sql.age");
    await run("tar", ["--create", "--gzip", "--directory", configurationRoot, "."], "configuration.tar.gz.age");
    await run("tar", ["--create", "--gzip", "--directory", postgresConfigurationRoot, "."], "postgres-configuration.tar.gz.age");
    const jsonArtifact = async (name, value) => {
      const path = join(scratch, name.replace(/\.age$/u, "")); await writeFile(path, stableJSON(value) + "\n", { mode: 0o600, flag: "wx" });
      return run("cat", [path], name);
    };
    await jsonArtifact("runtime-identities.json.age", runtime);
    await jsonArtifact("boundary-facts.json.age", { ...boundary, boundary: canonicalBoundary, migrations: migrationIdentity });
    await jsonArtifact("manifest.json.age", { format: "bm-online-encrypted-manifest-v1", id, source, boundary: canonicalBoundary,
      migrationIdentity, files: boundary.files, configurationSha256: before, database: boundary.database });
    if (before !== await configurationDigest(configuration) || stableJSON(postgresBefore) !== stableJSON(await postgresConfiguration(client))) throw new Error("CONTROL_PLANE_CHANGED");
    const artifacts = [];
    for (const name of (await readdir(sealed)).sort()) {
      const data = await readFile(join(sealed, name)); artifacts.push({ name, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") });
    }
    await jsonArtifact("binding-manifest.json.age", { format: "bm-online-binding-v1", id, source, boundary: canonicalBoundary,
      configurationSha256: before, artifacts, excludesSelf: true });
    if (signal?.aborted) throw new Error("CAPTURE_DEADLINE_EXCEEDED");
    const envelope = await publishSealedSet({ sealedDirectory: sealed, finalRoot: publicationRoot, signingKey, readOnlyGroupId,
      metadata: { id, source, boundary: canonicalBoundary, configurationSha256: before, writersPaused: false, producersComplete: true, controlPlaneStable: true } });
    published = true; return { id: envelope.id, boundary: envelope.boundary, source, artifacts: envelope.artifacts.length, offhostVerified: false };
  } finally {
    // These two random, task-created directories are the only cleanup targets.
    await rm(scratch, { recursive: true, force: true });
    if (!published) await rm(sealed, { recursive: true, force: true });
  }
}
