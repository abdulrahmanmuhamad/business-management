import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { applyDemoEnvironment, assertDemoBoundary, demoInfrastructureMarker, demoRoot } from "./demo-boundary.mjs";
import { root } from "./environment.mjs";

applyDemoEnvironment();
await assertDemoBoundary();
const databasePort = process.env.BM_POSTGRES_PORT ?? "55432";
const require = createRequire(new URL("../packages/database/package.json", import.meta.url));
const pg = require("pg");
async function databaseReady() {
  const probe = new pg.Client({ connectionString: `postgresql://bm_local_admin:bm_local_admin@127.0.0.1:${databasePort}/postgres`, connectionTimeoutMillis: 1000 });
  try { await probe.connect(); await probe.query("SELECT 1"); return true; }
  catch { return false; }
  finally { await probe.end().catch(() => undefined); }
}
if (!await databaseReady()) {
  const infra = spawnSync(process.execPath, [resolve(root, "scripts/dev-infra.mjs")], {
    cwd: root, env: { ...process.env, BM_DEMO_MODE: undefined,
      MIGRATION_DATABASE_URL: `postgresql://bm_dev:bm_dev@127.0.0.1:${databasePort}/bm_dev`,
      DATABASE_URL: `postgresql://bm_runtime:bm_runtime@127.0.0.1:${databasePort}/bm_dev`,
      WORKER_DATABASE_URL: `postgresql://bm_worker_runtime:bm_worker_runtime@127.0.0.1:${databasePort}/bm_dev` },
    stdio: "inherit", windowsHide: true
  });
  if (infra.error || infra.status !== 0) throw new Error("Unable to start local Owner Demo database.");
  await mkdir(demoRoot, { recursive: true });
  await writeFile(demoInfrastructureMarker, "started-by-owner-demo\n", { encoding: "utf8" });
}
const demo = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL, connectionTimeoutMillis: 2000 });
try {
  await demo.connect();
  const seeded = await demo.query("SELECT count(*)::integer AS count FROM bm_auth.users WHERE email LIKE '%@%-demo.invalid'");
  if ((seeded.rows[0]?.count ?? 0) < 9) throw new Error("Owner Demo seed is missing; run pnpm demo:reset first.");
} finally { await demo.end().catch(() => undefined); }

const child = spawn(process.execPath, [resolve(root, "scripts/dev.mjs")], {
  cwd: root, env: process.env, stdio: "inherit", windowsHide: true
});

async function ready(url) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) throw new Error("Owner Demo server exited before readiness.");
    try { if ((await fetch(url)).ok) return; } catch { /* retry bounded loopback readiness */ }
    await delay(500);
  }
  throw new Error(`Owner Demo readiness timed out: ${url}`);
}

try {
  await Promise.all([ready("http://localhost:3200/api/ready"), ready("http://127.0.0.1:3201/ready")]);
  console.log("Owner Demo ready: http://localhost:3200");
  console.log("OTP inbox: http://localhost:3200/demo/inbox");
  console.log("Accounts: .local/owner-demo/OWNER_DEMO_ACCOUNTS.md");
  console.log("Runbook: docs/runbooks/owner-demo.md");
  await new Promise((resolveExit) => child.once("exit", resolveExit));
} catch (error) {
  if (child.exitCode === null) child.kill("SIGTERM");
  throw error;
}
