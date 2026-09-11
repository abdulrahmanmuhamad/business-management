import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const envFile = resolve(root, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const pnpmCli = process.env.npm_execpath;
if (pnpmCli === undefined) throw new Error("Run development with pnpm dev.");
const pnpmCommand = pnpmCli.endsWith(".exe") ? pnpmCli : process.execPath;
const pnpmArguments = pnpmCli.endsWith(".exe") ? [] : [pnpmCli];
const packagesBuild = spawnSync(
  pnpmCommand,
  [...pnpmArguments, "-r", "--filter", "@bm/worker...", "--if-present", "build"],
  { stdio: "inherit" }
);
if (packagesBuild.status !== 0) process.exit(packagesBuild.status ?? 1);

const children = [
  spawn(process.execPath, [resolve(root, "apps/web/node_modules/next/dist/bin/next"), "dev"], {
    cwd: resolve(root, "apps/web"),
    env: process.env,
    stdio: "inherit"
  }),
  spawn(process.execPath, [resolve(root, "apps/worker/dist/server.js")], {
    cwd: resolve(root, "apps/worker"),
    env: process.env,
    stdio: "inherit"
  })
];

function waitForExit(child) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolveExit) => child.once("exit", (code) => resolveExit(code ?? 1)));
}

async function stop() {
  for (const child of children) child.kill("SIGTERM");
  await Promise.race([
    Promise.all(children.map(waitForExit)),
    new Promise((resolveDelay) => setTimeout(resolveDelay, 5_000))
  ]);
  for (const child of children) {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

function requestShutdown() {
  void stop().finally(() => process.exit(0));
}

process.once("SIGINT", requestShutdown);
process.once("SIGTERM", requestShutdown);

const result = await Promise.race(
  children.map(
    (child) =>
      new Promise((resolveExit) => child.once("exit", (code) => resolveExit(code ?? 1)))
  )
);
await stop();
process.exitCode = result;
