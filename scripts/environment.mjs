import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseWorkerConfig } from "../apps/worker/src/config.ts";
import { resolveAuthEnvironment } from "../apps/web/lib/auth-environment.ts";

export const root = resolve(import.meta.dirname, "..");
export const databaseVariables = [
  "MIGRATION_DATABASE_URL", "DATABASE_URL", "WORKER_DATABASE_URL",
  "TEST_MIGRATION_DATABASE_URL", "TEST_DATABASE_URL", "TEST_WORKER_DATABASE_URL"
];
export function loadEnvironment() {
  // CI and deployed processes use injected values, never a developer's file.
  if (!process.env.CI && !["ci", "staging", "production"].includes(process.env.BM_ENV) && existsSync(resolve(root, ".env"))) {
    process.loadEnvFile(resolve(root, ".env"));
  }
}
export function databaseAddress(value, label) {
  try {
    const url = new URL(value);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.username || !url.password ||
        !/^\/[a-z][a-z0-9_]*$/u.test(url.pathname) || url.search || url.hash) throw new Error();
    return url;
  } catch { throw new Error(`${label} must be a PostgreSQL URL with credentials and a database name, without query overrides.`); }
}
export function isLoopback(url) { return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname); }
function endpoint(url) { return `${isLoopback(url) ? "loopback" : url.hostname}:${url.port || "5432"}${url.pathname}`; }
export function port(value, label) {
  if (!/^\d+$/u.test(value ?? "") || Number(value) < 1 || Number(value) > 65535) throw new Error(`${label} must be an integer between 1 and 65535.`);
  return Number(value);
}
export function validateEnvironment(env) {
  const mode = env.BM_ENV;
  if (!["development", "test", "ci", "staging", "production"].includes(mode)) throw new Error("BM_ENV must be development, test, ci, staging or production.");
  if (env.CI && mode !== "ci") throw new Error("CI requires BM_ENV=ci.");
  const deployed = ["staging", "production"].includes(mode);
  const names = deployed ? databaseVariables.slice(0, 3) : databaseVariables;
  if (deployed && databaseVariables.slice(3).some((name) => env[name])) throw new Error("Deployed configuration must not contain test database credentials.");
  const urls = names.map((name) => databaseAddress(env[name], name));
  for (let i = 0; i < urls.length; i += 3) {
    if (endpoint(urls[i]) !== endpoint(urls[i + 1]) || endpoint(urls[i]) !== endpoint(urls[i + 2])) {
      throw new Error("Each migrator/business-runtime/worker-runtime group must address the same database.");
    }
    if (new Set(urls.slice(i, i + 3).map((url) => decodeURIComponent(url.username))).size !== 3 ||
        new Set(urls.slice(i, i + 3).map((url) => decodeURIComponent(url.password))).size !== 3) {
      throw new Error("Migrator, business-runtime and worker-runtime credentials must be distinct.");
    }
  }
  if (!deployed) {
    if (urls.some((url) => !isLoopback(url))) throw new Error("Development/test/CI databases must be loopback-hosted.");
    if (endpoint(urls[0]) === endpoint(urls[3])) throw new Error("Application and test databases must be separate.");
    if (!urls[3].pathname.endsWith("_test")) throw new Error("Test database names must end in _test.");
    if (new Set(urls.map((url) => decodeURIComponent(url.username))).size !== 6 ||
        new Set(urls.map((url) => decodeURIComponent(url.password))).size !== 6) throw new Error("All six development/test credentials must be separate.");
  }
  const worker = parseWorkerConfig(env);
  const webPort = port(env.WEB_PORT, "WEB_PORT");
  if (webPort === worker.port) throw new Error("WEB_PORT and WORKER_PORT must be separate.");
  const auth = resolveAuthEnvironment(env);
  if (!deployed && (typeof env.AUTH_TEST_CAPTURE_TOKEN !== "string" || env.AUTH_TEST_CAPTURE_TOKEN.length < 24)) {
    throw new Error("AUTH_TEST_CAPTURE_TOKEN must contain at least 24 characters outside deployed environments.");
  }
  return { mode, worker, webPort, auth };
}
export function requireLocalInfrastructure(env) {
  validateEnvironment(env);
  if (!["development", "test"].includes(env.BM_ENV) || env.CI) throw new Error("Local infrastructure commands require development/test mode outside CI.");
  const databasePort = port(env.BM_POSTGRES_PORT ?? "55432", "BM_POSTGRES_PORT");
  const expected = [
    ["bm_dev", "bm_dev"], ["bm_runtime", "bm_dev"], ["bm_worker_runtime", "bm_dev"],
    ["bm_test", "bm_test"], ["bm_test_runtime", "bm_test"], ["bm_test_worker_runtime", "bm_test"]
  ];
  databaseVariables.forEach((name, index) => {
    const url = databaseAddress(env[name], name);
    const [role, database] = expected[index];
    if (url.hostname !== "127.0.0.1" || Number(url.port) !== databasePort || url.username !== role || url.password !== role || url.pathname !== `/${database}`) {
      throw new Error(`${name} must match this worktree's synthetic local role/database and BM_POSTGRES_PORT before infrastructure setup.`);
    }
  });
  return databasePort;
}
export function requireTestReset(env) {
  validateEnvironment(env);
  if (!["development", "test", "ci"].includes(env.BM_ENV)) throw new Error("Test reset is only available in development/test/CI.");
}
