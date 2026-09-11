import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { parseWorkerConfig } from "../apps/worker/src/config.ts";

const expectedNode = "v24.21.0";
const expectedPnpm = "12.3.4";
if (process.version !== expectedNode) {
  throw new Error(`Node ${expectedNode} is required; current runtime is ${process.version}.`);
}
const pnpmCli = process.env.npm_execpath;
if (pnpmCli === undefined) throw new Error("Run environment validation through pnpm.");
const pnpmCommand = pnpmCli.endsWith(".exe") ? pnpmCli : process.execPath;
const pnpmArguments = pnpmCli.endsWith(".exe") ? [] : [pnpmCli];
const pnpmVersion = execFileSync(pnpmCommand, [...pnpmArguments, "--version"], {
  encoding: "utf8"
}).trim();
if (pnpmVersion !== expectedPnpm) {
  throw new Error(`pnpm ${expectedPnpm} is required; current runtime is ${pnpmVersion}.`);
}

const envFile = resolve(import.meta.dirname, "../.env");
if (!existsSync(envFile)) throw new Error("Create .env from .env.example before running local services.");
process.loadEnvFile(envFile);
if (!['development', 'test'].includes(process.env.BM_ENV ?? "")) {
  throw new Error("Local BM_ENV must be development or test.");
}
const requiredDatabaseVariables = [
  "MIGRATION_DATABASE_URL",
  "DATABASE_URL",
  "TEST_MIGRATION_DATABASE_URL",
  "TEST_DATABASE_URL"
];
for (const variable of requiredDatabaseVariables) {
  if (process.env[variable] === undefined) throw new Error(`${variable} is required.`);
}
if (process.env.DATABASE_URL === process.env.TEST_DATABASE_URL) {
  throw new Error("Development and test databases must be separate.");
}
const worker = parseWorkerConfig(process.env);
console.log(`Environment is valid for Node ${expectedNode} and pnpm ${expectedPnpm}; worker ${worker.enabled ? "enabled" : "explicitly disabled"}.`);
