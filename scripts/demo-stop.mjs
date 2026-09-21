import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { applyDemoEnvironment, assertDemoBoundary, demoInfrastructureMarker } from "./demo-boundary.mjs";
import { root } from "./environment.mjs";

applyDemoEnvironment();
await assertDemoBoundary();
if (!existsSync(demoInfrastructureMarker)) {
  console.log("Owner Demo did not start the shared local PostgreSQL service; nothing to stop.");
  process.exit(0);
}
const result = spawnSync(process.execPath, [resolve(root, "scripts/dev-infra.mjs"), "stop"], {
  cwd: root, env: { ...process.env, BM_DEMO_MODE: undefined,
    MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL?.replace("bm_demo:bm_demo", "bm_dev:bm_dev").replace("/bm_owner_demo", "/bm_dev"),
    DATABASE_URL: process.env.DATABASE_URL?.replace("bm_demo_runtime:bm_demo_runtime", "bm_runtime:bm_runtime").replace("/bm_owner_demo", "/bm_dev"),
    WORKER_DATABASE_URL: process.env.WORKER_DATABASE_URL?.replace("bm_demo_worker_runtime:bm_demo_worker_runtime", "bm_worker_runtime:bm_worker_runtime").replace("/bm_owner_demo", "/bm_dev") },
  stdio: "inherit", windowsHide: true
});
if (result.error || result.status !== 0) throw new Error("Unable to stop Owner Demo infrastructure.");
await rm(demoInfrastructureMarker, { force: true });
