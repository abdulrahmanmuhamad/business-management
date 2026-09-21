import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import net from "node:net";
import {
  demoInfrastructureMarker, demoInfrastructureRoot, defaultDemoPorts
} from "./demo-boundary.mjs";
import { checkedCommand, commandFailure, parsePostmasterIdentity, probeWindowsProcess } from "./demo-lifecycle.mjs";
import { root } from "./environment.mjs";

const require = createRequire(new URL("../packages/database/package.json", import.meta.url));
const { Client } = require("pg");
const dataRoot = resolve(demoInfrastructureRoot, "postgres-data");
const logPath = resolve(demoInfrastructureRoot, "postgres.log");

function canonical(path) { return resolve(path).toLowerCase(); }

function run(purpose, command, args, options = {}) {
  return checkedCommand(purpose, command, args, { cwd: root, ...options });
}

function postgresBin() {
  const candidates = [
    process.env.BM_POSTGRES_BIN,
    resolve(root, ".local", "postgresql-18.6", "pgsql", "bin"),
    resolve(root, "..", "business-management", ".local", "postgresql-18.6", "pgsql", "bin")
  ].filter(Boolean);
  const bin = candidates.find((candidate) => existsSync(resolve(candidate, "pg_ctl.exe")));
  if (!bin) throw new Error("Owner Demo requires the documented PostgreSQL 18.6 native binaries.");
  const pgCtl = resolve(bin, "pg_ctl.exe");
  const version = run("PostgreSQL version check", pgCtl, ["--version"], { stdio: "pipe" }).stdout.trim();
  if (version !== "pg_ctl (PostgreSQL) 18.6") throw new Error("Owner Demo requires PostgreSQL 18.6 exactly.");
  return { bin: resolve(bin), pgCtl };
}

async function readMarker() {
  if (!existsSync(demoInfrastructureMarker)) return undefined;
  return JSON.parse(await readFile(demoInfrastructureMarker, "utf8"));
}

async function saveMarker(marker) {
  await mkdir(demoInfrastructureRoot, { recursive: true });
  await writeFile(demoInfrastructureMarker, `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
}

async function portInUse(port) {
  return new Promise((resolveCheck) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(500);
    socket.once("connect", () => { socket.destroy(); resolveCheck(true); });
    socket.once("timeout", () => { socket.destroy(); resolveCheck(false); });
    socket.once("error", () => resolveCheck(false));
  });
}

function postmasterIdentity() {
  const path = resolve(dataRoot, "postmaster.pid");
  if (!existsSync(path)) return undefined;
  const identity = parsePostmasterIdentity(readFileSync(path, "utf8"));
  return { ...identity, process: probeWindowsProcess(identity.pid, "PostgreSQL process identity verification") };
}

function validateStaticMarker(marker) {
  if (!marker || marker.version !== 1 || marker.repoRoot !== canonical(root) ||
      marker.dataRoot !== canonical(dataRoot) || marker.port !== defaultDemoPorts.database ||
      typeof marker.postgresBin !== "string" || typeof marker.ownershipToken !== "string" || marker.ownershipToken.length < 30) {
    throw new Error("Owner Demo infrastructure ownership metadata is missing or does not match this worktree.");
  }
}

export async function verifyDemoInfrastructure() {
  const marker = await readMarker();
  validateStaticMarker(marker);
  const identity = postmasterIdentity();
  if (!identity?.process) throw new Error("Owner Demo PostgreSQL is not running for the recorded ownership identity.");
  return verifyRunningIdentity(marker, identity);
}

async function verifyRunningIdentity(marker, identity) {
  const command = String(identity.process.CommandLine ?? "").toLowerCase();
  const normalizedCommand = command.replaceAll("/", "\\");
  const processChecks = {
    executable: canonical(identity.process.ExecutablePath ?? "") === canonical(resolve(marker.postgresBin, "postgres.exe")),
    dataRoot: normalizedCommand.includes(canonical(dataRoot)),
    port: command.includes(String(marker.port)),
    token: command.includes(marker.ownershipToken.toLowerCase())
  };
  if (Object.values(processChecks).includes(false)) {
    throw new Error(`The process on the Owner Demo database port is not the recorded worktree-owned PostgreSQL process (${JSON.stringify(processChecks)}).`);
  }
  if (marker.pid !== identity.pid || marker.postmasterStartedAtEpoch !== identity.startedAtEpoch) {
    throw new Error("Owner Demo PostgreSQL PID/start identity does not match its ownership metadata.");
  }
  const client = new Client({
    connectionString: `postgresql://bm_local_admin:bm_local_admin@127.0.0.1:${marker.port}/postgres`,
    connectionTimeoutMillis: 1500
  });
  try {
    await client.connect();
    const result = await client.query("SELECT current_setting('data_directory') AS data, current_setting('port')::integer AS port, current_setting('cluster_name') AS token");
    const row = result.rows[0];
    if (canonical(row?.data ?? "") !== canonical(dataRoot) || row?.port !== marker.port || row?.token !== marker.ownershipToken) {
      throw new Error("Owner Demo PostgreSQL SQL identity does not match its ownership metadata.");
    }
  } finally { await client.end().catch(() => undefined); }
  return marker;
}

function nativeStatus(pgCtl) {
  const result = spawnSync(pgCtl, ["-D", dataRoot, "status"], {
    cwd: root, windowsHide: true, encoding: "utf8", stdio: "pipe"
  });
  if (!result.error && result.status === 0) return true;
  if (!result.error && result.status === 3) return false;
  throw commandFailure("PostgreSQL status check", result);
}

function postgresProcessChecks(marker, identity, bin = marker.postgresBin) {
  if (!identity?.process) return { executable: false, dataRoot: false, port: false, token: false };
  const command = String(identity.process.CommandLine ?? "").toLowerCase();
  const normalizedCommand = command.replaceAll("/", "\\");
  return {
    executable: canonical(identity.process.ExecutablePath ?? "") === canonical(resolve(bin, "postgres.exe")),
    dataRoot: normalizedCommand.includes(canonical(dataRoot)),
    port: command.includes(String(marker.port)),
    token: command.includes(marker.ownershipToken.toLowerCase())
  };
}

async function recordRunningMarker(marker, identity, bin) {
  const checks = postgresProcessChecks(marker, identity, bin);
  if (Object.values(checks).includes(false)) {
    throw new Error(`Owner Demo cannot prove the interrupted PostgreSQL process belongs to this worktree (${JSON.stringify(checks)}).`);
  }
  const running = { ...marker, postgresBin: resolve(bin), state: "running", pid: identity.pid,
    postmasterStartedAtEpoch: identity.startedAtEpoch, lastStartedAt: new Date().toISOString() };
  await saveMarker(running);
  return running;
}

function startNative(pgCtl, port, ownershipToken) {
  run("PostgreSQL startup", "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", String.raw`
    $ErrorActionPreference = 'Stop'
    $bmArguments = @('-D', ('"{0}"' -f $env:BM_OWNER_DEMO_DATA), '-l', ('"{0}"' -f $env:BM_OWNER_DEMO_LOG),
      '-w', '-t', '30', '-o', ('"-p {0} -h 127.0.0.1 -c cluster_name={1}"' -f $env:BM_OWNER_DEMO_PORT,$env:BM_OWNER_DEMO_TOKEN), 'start')
    $bmProcess = Start-Process -FilePath $env:BM_OWNER_DEMO_PG_CTL -ArgumentList $bmArguments -WindowStyle Hidden -PassThru
    if (-not $bmProcess.WaitForExit(40000)) { throw 'Timed out starting Owner Demo PostgreSQL' }
    exit $bmProcess.ExitCode
  `], { env: { ...process.env, BM_OWNER_DEMO_PG_CTL: pgCtl, BM_OWNER_DEMO_DATA: dataRoot,
    BM_OWNER_DEMO_LOG: logPath, BM_OWNER_DEMO_PORT: String(port), BM_OWNER_DEMO_TOKEN: ownershipToken }, stdio: "pipe" });
}

export async function ensureDemoInfrastructure() {
  const port = defaultDemoPorts.database;
  const { bin, pgCtl } = postgresBin();
  let marker = await readMarker();
  if (marker) validateStaticMarker(marker);
  let running = existsSync(resolve(dataRoot, "PG_VERSION")) && nativeStatus(pgCtl);
  let identity = running ? postmasterIdentity() : undefined;
  if (running && marker && (!identity?.process || Object.values(postgresProcessChecks(marker, identity, bin)).includes(false))) {
    if (await portInUse(port)) {
      throw new Error(`Port ${port} is occupied while PostgreSQL process ownership cannot be proven.`);
    }
    await rm(resolve(dataRoot, "postmaster.pid"), { force: true });
    running = false;
    identity = undefined;
  }
  if (running && marker?.pid === null && (marker.state === "starting" || marker.state === "stopped")) {
    if (!identity?.process) throw new Error("Interrupted Owner Demo PostgreSQL startup lost its recorded process.");
    marker = await recordRunningMarker(marker, identity, bin);
  }
  if (running) return verifyDemoInfrastructure();
  if (await portInUse(port)) throw new Error(`Port ${port} is occupied by a process not proven to be this worktree's Owner Demo PostgreSQL.`);
  const stalePidPath = resolve(dataRoot, "postmaster.pid");
  if (marker && existsSync(stalePidPath)) {
    const stale = postmasterIdentity();
    if (stale?.process && Object.values(postgresProcessChecks(marker, stale, bin)).every(Boolean)) {
      throw new Error("Owner Demo found a live owned PostgreSQL process whose status could not be verified.");
    }
    await rm(stalePidPath, { force: true });
  }
  if (!marker && existsSync(resolve(dataRoot, "PG_VERSION"))) {
    throw new Error("Owner Demo PostgreSQL data exists without ownership metadata; refusing to adopt it.");
  }
  await mkdir(demoInfrastructureRoot, { recursive: true });
  if (!existsSync(resolve(dataRoot, "PG_VERSION"))) {
    run("PostgreSQL data initialization", resolve(bin, "initdb.exe"),
      ["-D", dataRoot, "-U", "bm_local_admin", "-A", "trust", "--encoding=UTF8", "--locale=C"], { stdio: "inherit" });
  }
  marker ??= { version: 1, repoRoot: canonical(root), dataRoot: canonical(dataRoot), port,
    postgresBin: resolve(bin), ownershipToken: randomUUID(), createdAt: new Date().toISOString() };
  await saveMarker({ ...marker, state: "starting", pid: null, postmasterStartedAtEpoch: null });
  startNative(pgCtl, port, marker.ownershipToken);
  const startedIdentity = postmasterIdentity();
  if (!startedIdentity?.process) throw new Error("Owner Demo PostgreSQL exited before its process identity could be recorded.");
  marker = await recordRunningMarker(marker, startedIdentity, bin);
  await verifyDemoInfrastructure();
  run("local role initialization", resolve(bin, "psql.exe"), ["-X", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-p", String(port),
    "-U", "bm_local_admin", "-d", "postgres", "-f", resolve(root, "infra/postgres/init/001_local_roles.sql")], { stdio: "inherit" });
  return marker;
}

export async function stopDemoInfrastructure() {
  let marker = await readMarker();
  validateStaticMarker(marker);
  const { bin, pgCtl } = postgresBin();
  const stalePidPath = resolve(dataRoot, "postmaster.pid");
  let running = existsSync(resolve(dataRoot, "PG_VERSION")) && nativeStatus(pgCtl);
  let identity = running ? postmasterIdentity() : undefined;
  if (running && (!identity?.process || Object.values(postgresProcessChecks(marker, identity, bin)).includes(false))) {
    if (await portInUse(marker.port)) {
      throw new Error(`Port ${marker.port} is occupied while PostgreSQL process ownership cannot be proven; refusing to alter that process.`);
    }
    await rm(stalePidPath, { force: true });
    running = false;
    identity = undefined;
  }
  if (!running) {
    if (await portInUse(marker.port)) {
      throw new Error(`Port ${marker.port} is occupied while the recorded Owner Demo PostgreSQL is stopped; refusing to alter that process.`);
    }
    const stale = postmasterIdentity();
    if (stale?.process && Object.values(postgresProcessChecks(marker, stale, bin)).every(Boolean)) {
      throw new Error("Owner Demo found a live owned PostgreSQL process whose stopped state could not be verified.");
    }
    await rm(stalePidPath, { force: true });
    await saveMarker({ ...marker, state: "stopped", pid: null, postmasterStartedAtEpoch: null,
      lastStoppedAt: new Date().toISOString() });
    return { alreadyStopped: true };
  }
  if (marker.pid === null && (marker.state === "starting" || marker.state === "stopped")) {
    if (!identity?.process) throw new Error("Owner Demo PostgreSQL exited before shutdown ownership could be verified.");
    marker = await recordRunningMarker(marker, identity, bin);
  }
  await verifyDemoInfrastructure();
  run("PostgreSQL shutdown", pgCtl, ["-D", dataRoot, "-w", "-t", "30", "-m", "fast", "stop"], { stdio: "pipe" });
  await rm(stalePidPath, { force: true });
  await saveMarker({ ...marker, state: "stopped", pid: null, postmasterStartedAtEpoch: null,
    lastStoppedAt: new Date().toISOString() });
  return { alreadyStopped: false };
}
