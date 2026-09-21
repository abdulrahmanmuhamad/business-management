import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import net from "node:net";
import { applyDemoEnvironment, assertDemoBoundary, demoRuntimeMarker } from "./demo-boundary.mjs";
import { ensureDemoInfrastructure, verifyDemoInfrastructure } from "./demo-infrastructure.mjs";
import { root } from "./environment.mjs";

applyDemoEnvironment();
await assertDemoBoundary();
async function assertPortFree(value, name) {
  const occupied = await new Promise((resolveCheck) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: Number(value) });
    socket.setTimeout(500);
    socket.once("connect", () => { socket.destroy(); resolveCheck(true); });
    socket.once("timeout", () => { socket.destroy(); resolveCheck(false); });
    socket.once("error", () => resolveCheck(false));
  });
  if (occupied) throw new Error(`${name} port ${value} is already occupied; Owner Demo refuses stale or unrelated services.`);
}
await assertPortFree(process.env.WEB_PORT, "Web");
await assertPortFree(process.env.WORKER_PORT, "Worker");
await ensureDemoInfrastructure();
await verifyDemoInfrastructure();
const require = createRequire(new URL("../packages/database/package.json", import.meta.url));
const pg = require("pg");
const demo = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL, connectionTimeoutMillis: 2000 });
try {
  await demo.connect();
  const seeded = await demo.query("SELECT count(*)::integer AS count FROM bm_auth.users WHERE email LIKE '%@%-demo.invalid'");
  if ((seeded.rows[0]?.count ?? 0) < 9) throw new Error("Owner Demo seed is missing; run pnpm demo:reset first.");
} finally { await demo.end().catch(() => undefined); }

const generation = randomUUID();
const runtimeEnvironment = { ...process.env, BM_DEMO_GENERATION_TOKEN: generation };

const child = spawn(process.execPath, [resolve(root, "scripts/dev.mjs")], {
  cwd: root, env: runtimeEnvironment, stdio: "inherit", windowsHide: true
});
const childIdentityResult = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
  "$p=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $env:BM_OWNER_DEMO_PID); if($null -eq $p){exit 7}; [pscustomobject]@{CreationDate=$p.CreationDate;CommandLine=$p.CommandLine}|ConvertTo-Json -Compress"],
{ env: { ...process.env, BM_OWNER_DEMO_PID: String(child.pid) }, encoding: "utf8", windowsHide: true });
if (childIdentityResult.status !== 0) throw new Error("Unable to record the Owner Demo runtime process identity.");
const childIdentity = JSON.parse(childIdentityResult.stdout.trim());
await writeFile(demoRuntimeMarker, `${JSON.stringify({ version: 1, repoRoot: resolve(root).toLowerCase(),
  launcherPid: process.pid, childPid: child.pid, childCreationDate: childIdentity.CreationDate,
  generation, startedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });

async function ready(url, service) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) throw new Error("Owner Demo server exited before readiness.");
    try {
      const response = await fetch(url);
      const body = await response.json();
      if (response.ok && body.service === service && response.headers.get("x-bm-demo-generation") === generation) return;
    } catch { /* retry bounded loopback readiness */ }
    await delay(500);
  }
  throw new Error(`Owner Demo readiness timed out: ${url}`);
}

try {
  await Promise.all([ready(`${process.env.BETTER_AUTH_URL}/api/ready`, "web"),
    ready(`http://127.0.0.1:${process.env.WORKER_PORT}/ready`, "worker")]);
  console.log(`Owner Demo ready: ${process.env.BETTER_AUTH_URL}`);
  console.log(`OTP inbox: ${process.env.BETTER_AUTH_URL}/demo/inbox`);
  console.log("Accounts: .local/owner-demo/state/OWNER_DEMO_ACCOUNTS.md");
  console.log("Runbook: docs/runbooks/owner-demo.md");
  await new Promise((resolveExit) => child.once("exit", resolveExit));
} catch (error) {
  if (child.exitCode === null && process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } else if (child.exitCode === null) child.kill("SIGTERM");
  throw error;
} finally {
  await rm(demoRuntimeMarker, { force: true });
}
