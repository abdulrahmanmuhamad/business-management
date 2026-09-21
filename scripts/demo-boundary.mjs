import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { databaseAddress, isLoopback, loadEnvironment, port, root } from "./environment.mjs";

export const demoDatabaseName = "bm_owner_demo";
export const demoRoot = resolve(root, ".local", "owner-demo");
export const demoEvidenceRoot = resolve(demoRoot, "private-evidence");
export const demoCredentialSheet = resolve(demoRoot, "OWNER_DEMO_ACCOUNTS.md");
export const demoManifest = resolve(demoRoot, "demo-manifest.json");
export const demoInfrastructureMarker = resolve(demoRoot, "INFRASTRUCTURE_OWNED");
export const demoMigrationChecksum = "4b58582a5e44ee879549c9ee18c016a568bd36ba1e0be4158b346fe4e429b63b";

export function assertDemoMigrationChecksum(contents) {
  const checksum = createHash("sha256").update(contents).digest("hex");
  if (checksum !== demoMigrationChecksum) {
    throw new Error("Migration 035 checksum mismatch; reset refused before destructive work.");
  }
  return checksum;
}

export function applyDemoEnvironment(env = process.env) {
  loadEnvironment();
  const databasePort = port(env.BM_DEMO_POSTGRES_PORT ?? "55432", "BM_DEMO_POSTGRES_PORT");
  const origin = "http://localhost:3200";
  const localPostgres = resolve(root, ".local", "postgresql-18.6", "pgsql", "bin");
  const sharedPostgres = resolve(root, "..", "business-management", ".local", "postgresql-18.6", "pgsql", "bin");
  const postgresBin = env.BM_POSTGRES_BIN ?? (existsSync(resolve(localPostgres, "pg_ctl.exe"))
    ? localPostgres : existsSync(resolve(sharedPostgres, "pg_ctl.exe")) ? sharedPostgres : undefined);
  Object.assign(env, {
    BM_ENV: "development",
    BM_DEMO_MODE: "true",
    BM_POSTGRES_PORT: String(databasePort),
    BM_INFRA_MODE: env.BM_DEMO_INFRA_MODE ?? (postgresBin === undefined ? "auto" : "native"),
    ...(postgresBin === undefined ? {} : { BM_POSTGRES_BIN: postgresBin }),
    MIGRATION_DATABASE_URL: `postgresql://bm_demo:bm_demo@127.0.0.1:${databasePort}/${demoDatabaseName}`,
    DATABASE_URL: `postgresql://bm_demo_runtime:bm_demo_runtime@127.0.0.1:${databasePort}/${demoDatabaseName}`,
    WORKER_DATABASE_URL: `postgresql://bm_demo_worker_runtime:bm_demo_worker_runtime@127.0.0.1:${databasePort}/${demoDatabaseName}`,
    TEST_MIGRATION_DATABASE_URL: `postgresql://bm_test:bm_test@127.0.0.1:${databasePort}/bm_test`,
    TEST_DATABASE_URL: `postgresql://bm_test_runtime:bm_test_runtime@127.0.0.1:${databasePort}/bm_test`,
    TEST_WORKER_DATABASE_URL: `postgresql://bm_test_worker_runtime:bm_test_worker_runtime@127.0.0.1:${databasePort}/bm_test`,
    WEB_PORT: "3200",
    WORKER_PORT: "3201",
    WORKER_ENABLED: "true",
    PRIVATE_OBJECT_STORAGE_ROOT: demoEvidenceRoot,
    BETTER_AUTH_URL: origin,
    AUTH_RP_ID: "localhost",
    AUTH_RP_ORIGIN: origin,
    AUTH_MAIL_MODE: "capture",
    BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET ?? "bm-local-synthetic-secret-change-me-0000000000000000",
    AUTH_TEST_CAPTURE_TOKEN: env.AUTH_TEST_CAPTURE_TOKEN ?? "bm-owner-demo-test-capture-token-00000000"
  });
  return env;
}

function inside(parent, child) {
  const value = relative(parent, child);
  return value !== "" && !value.startsWith("..") && !isAbsolute(value);
}

export async function assertDemoBoundary(env = process.env) {
  if (env.BM_DEMO_MODE !== "true") throw new Error("Owner Demo requires BM_DEMO_MODE=true.");
  if (env.BM_ENV !== "development") throw new Error("Owner Demo requires the non-production development environment.");
  if (env.CI) throw new Error("Owner Demo refuses to run in CI.");
  for (const name of ["MIGRATION_DATABASE_URL", "DATABASE_URL", "WORKER_DATABASE_URL"]) {
    const url = databaseAddress(env[name], name);
    if (!isLoopback(url)) throw new Error(`${name} must use a loopback database host.`);
    if (!url.pathname.endsWith("_demo")) throw new Error(`${name} database name must end with _demo.`);
    if (url.pathname !== `/${demoDatabaseName}`) throw new Error(`${name} must target only ${demoDatabaseName}.`);
  }
  if (env.WEB_PORT !== "3200" || env.WORKER_PORT !== "3201") {
    throw new Error("Owner Demo web and worker ports must remain the isolated loopback ports 3200 and 3201.");
  }
  for (const name of ["BETTER_AUTH_URL", "AUTH_RP_ORIGIN"]) {
    const url = new URL(env[name] ?? "");
    if (!isLoopback(url) || url.protocol !== "http:") throw new Error(`${name} must be a loopback HTTP origin.`);
  }
  if (env.AUTH_MAIL_MODE !== "capture") throw new Error("Owner Demo requires loopback OTP capture.");
  if (env.WORKER_ENABLED !== "true") throw new Error("Owner Demo worker must be enabled.");
  const evidence = resolve(env.PRIVATE_OBJECT_STORAGE_ROOT ?? "");
  const canonicalRoot = existsSync(demoRoot) ? realpathSync(demoRoot) : demoRoot;
  const canonicalEvidence = existsSync(evidence) ? realpathSync(evidence) : evidence;
  if (!isAbsolute(evidence) || !inside(canonicalRoot, canonicalEvidence) || canonicalEvidence !== demoEvidenceRoot) {
    throw new Error("Owner Demo evidence storage must be the isolated .local/owner-demo/private-evidence directory.");
  }
  const forbidden = ["production", "staging", "prod-secret", "live-secret"];
  const relevant = [env.BETTER_AUTH_URL, env.AUTH_RP_ORIGIN, env.DATABASE_URL, env.BETTER_AUTH_SECRET]
    .filter((value) => typeof value === "string").join("\n").toLowerCase();
  if (forbidden.some((value) => relevant.includes(value))) throw new Error("Owner Demo refuses production or staging configuration.");
  const migration = await readFile(resolve(root, "packages/database/migrations/035_bm013_foundation_followup.sql"));
  const checksum = assertDemoMigrationChecksum(migration);
  return { databasePort: port(env.BM_POSTGRES_PORT ?? "55432", "BM_POSTGRES_PORT"), checksum };
}
