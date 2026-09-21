import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { applyDemoEnvironment, assertDemoBoundary, demoInfrastructureMarker, demoRuntimeMarker } from "./demo-boundary.mjs";
import { stopDemoInfrastructure } from "./demo-infrastructure.mjs";
import { root } from "./environment.mjs";

applyDemoEnvironment();
await assertDemoBoundary();
if (existsSync(demoRuntimeMarker)) {
  const marker = JSON.parse(await readFile(demoRuntimeMarker, "utf8"));
  if (marker.version !== 1 || marker.repoRoot !== resolve(root).toLowerCase() || !Number.isSafeInteger(marker.childPid) ||
      typeof marker.generation !== "string" || typeof marker.childCreationDate !== "string") {
    throw new Error("Owner Demo runtime metadata does not match this worktree; refusing to stop a process.");
  }
  const identityResult = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$p=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $env:BM_OWNER_DEMO_PID); if($null -eq $p){exit 7}; [pscustomobject]@{CreationDate=$p.CreationDate;CommandLine=$p.CommandLine}|ConvertTo-Json -Compress"],
  { env: { ...process.env, BM_OWNER_DEMO_PID: String(marker.childPid) }, encoding: "utf8", windowsHide: true });
  if (identityResult.status === 7) {
    await rm(demoRuntimeMarker, { force: true });
  } else if (identityResult.status !== 0) {
    throw new Error("Unable to verify the recorded Owner Demo runtime process; refusing to stop it.");
  } else {
    const identity = JSON.parse(identityResult.stdout.trim());
    const command = String(identity.CommandLine ?? "").toLowerCase();
    if (identity.CreationDate !== marker.childCreationDate || !command.includes(resolve(root, "scripts", "dev.mjs").toLowerCase())) {
      throw new Error("Recorded runtime PID has been reused or does not belong to this worktree; refusing to stop it.");
    }
    for (const [url, service] of [[`${process.env.BETTER_AUTH_URL}/api/ready`, "web"],
      [`http://127.0.0.1:${process.env.WORKER_PORT}/ready`, "worker"]]) {
      const response = await fetch(url).catch(() => undefined);
      if (response?.ok) {
        const body = await response.json();
        if (body.service !== service || response.headers.get("x-bm-demo-generation") !== marker.generation) {
          throw new Error("Owner Demo readiness identity does not match the recorded runtime; refusing to stop it.");
        }
      }
    }
    const stopped = spawnSync("taskkill", ["/PID", String(marker.childPid), "/T", "/F"], {
      stdio: "inherit", windowsHide: true
    });
    if (stopped.error || stopped.status !== 0) throw new Error("Unable to stop the recorded Owner Demo runtime.");
    await rm(demoRuntimeMarker, { force: true });
  }
}
if (existsSync(demoInfrastructureMarker)) await stopDemoInfrastructure();
console.log("Owner Demo runtime stopped; isolated database data and ownership metadata were retained.");
