import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { applyDemoEnvironment, assertDemoBoundary, demoInfrastructureMarker, demoRuntimeMarker } from "./demo-boundary.mjs";
import { stopDemoInfrastructure } from "./demo-infrastructure.mjs";
import { commandFailure, loopbackPortInUse, probeWindowsProcess, runtimeIdentityOwned } from "./demo-lifecycle.mjs";
import { root } from "./environment.mjs";

applyDemoEnvironment();
await assertDemoBoundary();
if (existsSync(demoRuntimeMarker)) {
  const marker = JSON.parse(await readFile(demoRuntimeMarker, "utf8"));
  if (marker.version !== 1 || marker.repoRoot !== resolve(root).toLowerCase() || !Number.isSafeInteger(marker.childPid) ||
      typeof marker.generation !== "string" || typeof marker.childCreationDate !== "string") {
    throw new Error("Owner Demo runtime metadata does not match this worktree; refusing to stop a process.");
  }
  const identity = probeWindowsProcess(marker.childPid, "runtime process identity verification");
  if (identity === undefined) {
    await rm(demoRuntimeMarker, { force: true });
  } else {
    const owned = runtimeIdentityOwned(marker, identity, { repoRoot: root, executablePath: process.execPath });
    if (!owned) {
      await rm(demoRuntimeMarker, { force: true });
      console.warn("Owner Demo discarded a stale runtime PID marker without altering its current process.");
    } else {
      for (const [url, service] of [[`${process.env.BETTER_AUTH_URL}/api/ready`, "web"],
        [`http://127.0.0.1:${process.env.WORKER_PORT}/ready`, "worker"]]) {
        const response = await fetch(url).catch(() => undefined);
        if (response?.ok) {
          const body = await response.json().catch(() => undefined);
          if (body?.service !== service || response.headers.get("x-bm-demo-generation") !== marker.generation) {
            throw new Error("Owner Demo readiness identity does not match the recorded runtime; refusing to stop it.");
          }
        }
      }
      const stopped = spawnSync("taskkill", ["/PID", String(marker.childPid), "/T", "/F"], {
        encoding: "utf8", windowsHide: true
      });
      if (stopped.error || stopped.status !== 0) {
        const after = probeWindowsProcess(marker.childPid, "runtime shutdown verification");
        if (after !== undefined) throw commandFailure("runtime shutdown", stopped);
      }
      await rm(demoRuntimeMarker, { force: true });
    }
  }
}
for (const [name, value] of [["web", process.env.WEB_PORT], ["worker", process.env.WORKER_PORT]]) {
  if (await loopbackPortInUse(value)) {
    throw new Error(`Owner Demo ${name} port ${value} remains occupied; no unverified process was altered.`);
  }
}
if (existsSync(demoInfrastructureMarker)) await stopDemoInfrastructure();
console.log("Owner Demo runtime stopped; isolated database data and ownership metadata were retained.");
