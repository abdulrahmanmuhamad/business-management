import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { defaultDemoPorts } from "../../scripts/demo-boundary.mjs";

const root = resolve(import.meta.dirname, "../..");
const ownership = resolve(root, ".local", "owner-demo", "infrastructure", "ownership.json");
const runtime = resolve(root, ".local", "owner-demo", "infrastructure", "runtime.json");
const protectedNames = new Set([
  "bm_demo_mode", "bm_env", "node_env", "app_env", "environment", "vercel_env", "ci", "github_actions",
  "vercel", "bm_postgres_port", "migration_database_url", "database_url", "worker_database_url", "web_port",
  "worker_port", "private_object_storage_root", "better_auth_url", "auth_rp_origin", "auth_mail_mode",
  "bm_governed_demo_test", "bm_owner_demo_manifest", "bm_owner_demo_worker_index"
]);

function isolatedEnvironment(changes: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !protectedNames.has(name.toLowerCase())));
  return { ...environment, ...changes };
}

function ownershipSnapshot() {
  return existsSync(ownership) ? {
    content: readFileSync(ownership, "utf8"), modified: statSync(ownership).mtimeMs
  } : null;
}

function unsafe(script: string, changes: NodeJS.ProcessEnv) {
  const before = ownershipSnapshot();
  const result = spawnSync(process.execPath, [resolve(root, "scripts", script)], {
    cwd: root, env: isolatedEnvironment(changes), encoding: "utf8", windowsHide: true, timeout: 10_000
  });
  expect(result.status, `${script}: ${result.stdout}\n${result.stderr}`).not.toBe(0);
  expect(ownershipSnapshot()).toEqual(before);
}

describe("Owner Demo process entrypoints", () => {
  for (const script of ["demo-reset.mjs", "demo-start.mjs", "demo-stop.mjs"]) {
    it(`${script} rejects missing, false, and production caller intent`, () => {
      unsafe(script, {});
      unsafe(script, { BM_DEMO_MODE: "false" });
      unsafe(script, { BM_DEMO_MODE: "true", NODE_ENV: "production" });
    });
  }

  it("reset rejects deceptive booleans, staging, remote, port, path, and database inputs", () => {
    for (const changes of [
      { BM_DEMO_MODE: " true" },
      { BM_DEMO_MODE: "TRUE" },
      { BM_DEMO_MODE: "true", CI: "" },
      { BM_DEMO_MODE: "true", CI: "yes" },
      { BM_DEMO_MODE: "true", APP_ENV: "staging" },
      { BM_DEMO_MODE: "true", DATABASE_URL: "postgresql://demo:demo@db.example.invalid/bm_owner_demo" },
      { BM_DEMO_MODE: "true", WEB_PORT: "80" },
      { BM_DEMO_MODE: "true", PRIVATE_OBJECT_STORAGE_ROOT: resolve(root, ".local", "other") },
      { BM_DEMO_MODE: "true", MIGRATION_DATABASE_URL: "postgresql://bm_demo:bm_demo@127.0.0.1/business" }
    ]) unsafe("demo-reset.mjs", changes);
  });

  for (const [service, port] of [["web", defaultDemoPorts.web], ["worker", defaultDemoPorts.worker]] as const) {
    it(`start refuses a stale ${service} readiness service`, async () => {
      const server = createServer((_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ service, status: "ready", database: "ready" }));
      });
      await new Promise<void>((resolveListen) => server.listen(port, "127.0.0.1", resolveListen));
      try { unsafe("demo-start.mjs", { BM_DEMO_MODE: "true" }); }
      finally { await new Promise<void>((resolveClose) => server.close(() => resolveClose())); }
    });
  }

  it("stop discards a stale or PID-reused runtime marker without touching the foreign process", async () => {
    const previous = existsSync(runtime) ? readFileSync(runtime, "utf8") : undefined;
    const previousOwnership = existsSync(ownership) ? readFileSync(ownership, "utf8") : undefined;
    const harmless = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true });
    try {
      await new Promise<void>((resolveSpawn, rejectSpawn) => {
        harmless.once("spawn", resolveSpawn);
        harmless.once("error", rejectSpawn);
      });
      mkdirSync(resolve(runtime, ".."), { recursive: true });
      writeFileSync(runtime, JSON.stringify({ version: 1, repoRoot: root.toLowerCase(), launcherPid: 1,
        childPid: harmless.pid, childCreationDate: "reused-pid-sentinel", generation: "stale-generation" }));
      const result = spawnSync(process.execPath, [resolve(root, "scripts", "demo-stop.mjs")], {
        cwd: root, env: isolatedEnvironment({ BM_DEMO_MODE: "true" }), encoding: "utf8", windowsHide: true, timeout: 10_000
      });
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(harmless.exitCode).toBeNull();
      expect(existsSync(runtime)).toBe(false);
    } finally {
      harmless.kill();
      if (previous === undefined) rmSync(runtime, { force: true });
      else writeFileSync(runtime, previous);
      if (previousOwnership === undefined) rmSync(ownership, { force: true });
      else writeFileSync(ownership, previousOwnership);
    }
  });
});
