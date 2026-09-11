import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { loadEnvironment, validateEnvironment } from "./environment.mjs";
import { pnpmCommand } from "./pnpm-command.mjs";

const root = resolve(import.meta.dirname, "..");
loadEnvironment();
const { mode } = validateEnvironment(process.env);
if (!["development", "test"].includes(mode)) throw new Error("Development server requires development/test mode.");

const pnpm = pnpmCommand();
const packagesBuild = spawnSync(
  pnpm.command,
  [...pnpm.args, "-r", "--filter", "@bm/worker...", "--if-present", "build"],
  { stdio: "inherit", windowsHide: true }
);
if (packagesBuild.status !== 0) process.exit(packagesBuild.status ?? 1);

const children = [
  spawn(process.execPath, [resolve(root, "apps/web/node_modules/next/dist/bin/next"), "dev", "--hostname", "127.0.0.1", "--port", process.env.WEB_PORT], {
    cwd: resolve(root, "apps/web"),
    env: process.env,
    stdio: "inherit", windowsHide: true
  }),
  spawn(process.execPath, [resolve(root, "apps/worker/dist/server.js")], {
    cwd: resolve(root, "apps/worker"),
    env: process.env,
    stdio: "inherit", windowsHide: true
  })
];

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode ?? 1);
  return new Promise((resolveExit) => child.once("exit", (code) => resolveExit(code ?? 1)));
}

async function stop() {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    if (process.platform === "win32") {
      // Next dev creates a descendant; terminate only this exact child's tree.
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else child.kill("SIGTERM");
  }
  await Promise.race([
    Promise.all(children.map(waitForExit)),
    new Promise((resolveDelay) => setTimeout(resolveDelay, 5_000))
  ]);
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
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
