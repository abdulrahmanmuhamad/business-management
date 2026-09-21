import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import net from "node:net";

const diagnosticLimit = 2_000;

export function stableDemoUuid(key) {
  const hex = createHash("sha256").update(`bm-owner-demo-stable:${key}`).digest("hex");
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function collisionSafeMappings(items) {
  if (new Set(items.map((item) => item.from)).size !== items.length ||
      new Set(items.map((item) => item.to)).size !== items.length) {
    throw new Error("Owner Demo identity remapping must be one-to-one.");
  }
  const active = items.filter((item) => item.from !== item.to);
  const occupied = new Set(active.flatMap((item) => [item.from, item.to]));
  const temporary = new Set();
  const staged = active.map((item) => {
    let suffix = 0;
    let intermediate;
    do {
      intermediate = stableDemoUuid(`identity-remap:${item.label}:${item.from}:${item.to}:${suffix}`);
      suffix += 1;
    } while (occupied.has(intermediate) || temporary.has(intermediate));
    temporary.add(intermediate);
    return { ...item, intermediate };
  });
  return {
    first: staged.map(({ from, intermediate, label }) => ({ from, to: intermediate, label })),
    second: staged.map(({ intermediate, to, label }) => ({ from: intermediate, to, label }))
  };
}

export function canonicalFixtureDisposition({ databaseExists, stateExists, metadataExists, metadata,
  fixtureVersion, identityVersion, migrationChecksum }) {
  if (databaseExists !== (stateExists && metadataExists) || stateExists !== metadataExists) {
    throw new Error("Canonical Owner Demo fixture database/files are incomplete; reset refused without changing the current demo.");
  }
  if (!databaseExists) return "fresh";
  if (metadata?.migrationChecksum !== migrationChecksum) {
    throw new Error("Canonical Owner Demo fixture does not match the reviewed migration checksum.");
  }
  if (metadata.version === fixtureVersion && metadata.canonicalIdentityVersion === identityVersion) return "reuse";
  if (Number.isSafeInteger(metadata?.version) && metadata.version >= 1 && metadata.version < fixtureVersion) return "rebuild";
  throw new Error("Canonical Owner Demo fixture metadata version is unsupported.");
}

export function safeCommandDiagnostic(value) {
  return String(value ?? "")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^@\s]+@/giu, "$1[credentials-redacted]@")
    .replace(/\b(password|secret|token)(\s*[=:]\s*)[^\s,;]+/giu, "$1$2[redacted]")
    .replace(/[^\x09\x0a\x0d\x20-\x7e]/gu, "")
    .trim()
    .slice(-diagnosticLimit);
}

export function commandFailure(purpose, result) {
  const exitCode = result.status ?? "spawn error";
  const diagnostic = safeCommandDiagnostic(result.error?.message ?? result.stderr ?? "");
  return new Error(`Owner Demo ${purpose} failed (exit ${exitCode})${diagnostic ? `: ${diagnostic}` : "."}`);
}

export function checkedCommand(purpose, command, args, options = {}) {
  const result = spawnSync(command, args, { windowsHide: true, encoding: "utf8", ...options });
  if (result.error || result.status !== 0) throw commandFailure(purpose, result);
  return result;
}

export function processProbeIdentity(result, pid, purpose = "process identity verification") {
  if (result.status === 7 && !result.error) return undefined;
  if (result.error || result.status !== 0) throw commandFailure(purpose, result);
  try {
    const identity = JSON.parse(result.stdout.trim());
    if (Number(identity.ProcessId) !== pid) throw new Error("returned a different PID");
    return identity;
  } catch (error) {
    throw new Error(`Owner Demo ${purpose} returned invalid process identity: ${safeCommandDiagnostic(error.message)}`);
  }
}

export function probeWindowsProcess(pid, purpose = "process identity verification") {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$p=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $env:BM_OWNER_DEMO_PID); if($null -eq $p){exit 7}; [pscustomobject]@{ProcessId=$p.ProcessId;CreationDate=$p.CreationDate;ExecutablePath=$p.ExecutablePath;CommandLine=$p.CommandLine}|ConvertTo-Json -Compress"],
  { env: { ...process.env, BM_OWNER_DEMO_PID: String(pid) }, encoding: "utf8", windowsHide: true });
  return processProbeIdentity(result, pid, purpose);
}

export function runtimeIdentityOwned(marker, identity, { repoRoot, executablePath }) {
  if (!identity) return false;
  const command = String(identity.CommandLine ?? "").toLowerCase().replaceAll("/", "\\");
  return identity.CreationDate === marker.childCreationDate &&
    String(identity.ExecutablePath ?? "").toLowerCase() === String(executablePath).toLowerCase() &&
    command.includes(`${String(repoRoot).toLowerCase().replaceAll("/", "\\")}\\scripts\\dev.mjs`);
}

export function parsePostmasterIdentity(contents) {
  const lines = String(contents).split(/\r?\n/u);
  const pid = Number(lines[0]);
  const startedAtEpoch = Number(lines[2]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(startedAtEpoch) || startedAtEpoch <= 0) {
    throw new Error("Owner Demo PostgreSQL postmaster identity is malformed.");
  }
  return { pid, startedAtEpoch };
}

export async function stageDemoState(stateRoot) {
  const backup = `${stateRoot}.previous`;
  await rm(backup, { recursive: true, force: true });
  const retained = existsSync(stateRoot);
  if (retained) await rename(stateRoot, backup);
  return { stateRoot, backup, retained };
}

export async function restoreDemoState(staged) {
  await rm(staged.stateRoot, { recursive: true, force: true });
  if (staged.retained && existsSync(staged.backup)) await rename(staged.backup, staged.stateRoot);
}

export async function commitDemoState(staged) {
  await rm(staged.backup, { recursive: true, force: true });
}

export async function loopbackPortInUse(port) {
  return new Promise((resolveCheck) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: Number(port) });
    socket.setTimeout(500);
    socket.once("connect", () => { socket.destroy(); resolveCheck(true); });
    socket.once("timeout", () => { socket.destroy(); resolveCheck(false); });
    socket.once("error", () => resolveCheck(false));
  });
}
