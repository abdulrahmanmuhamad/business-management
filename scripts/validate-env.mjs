import { execFileSync } from "node:child_process";
import { loadEnvironment, validateEnvironment } from "./environment.mjs";
import { pnpmCommand } from "./pnpm-command.mjs";

const expectedNode = "v24.21.0";
const expectedPnpm = "12.3.4";
if (process.version !== expectedNode) {
  throw new Error(`Node ${expectedNode} is required; current runtime is ${process.version}.`);
}
const pnpm = pnpmCommand();
const pnpmVersion = execFileSync(pnpm.command, [...pnpm.args, "--version"], {
  encoding: "utf8"
}).trim();
if (pnpmVersion !== expectedPnpm) {
  throw new Error(`pnpm ${expectedPnpm} is required; current runtime is ${pnpmVersion}.`);
}

loadEnvironment();
const { mode, worker } = validateEnvironment(process.env);
console.log(`Environment ${mode} is valid for Node ${expectedNode} and pnpm ${expectedPnpm}; worker ${worker.enabled ? "enabled" : "explicitly disabled"}.`);
