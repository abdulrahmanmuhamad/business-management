import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { databaseAddress, isLoopback, port, root } from "./environment.mjs";

export const demoDatabaseName = "bm_owner_demo";
export const governedDemoTestToken = "owner-demo-governed-test-v1";
export const governedDemoTestActive = (env = process.env) => env.BM_GOVERNED_DEMO_TEST === governedDemoTestToken;
const testMode = governedDemoTestActive();
function governedWorkerIndex(env = process.env) {
  const value = env.BM_OWNER_DEMO_WORKER_INDEX;
  if (value === undefined) return null;
  if (!/^[0-3]$/u.test(value)) throw new Error("Governed demo worker index must be an integer from 0 through 3.");
  return Number(value);
}
export function governedDemoPorts(env = process.env) {
  const index = governedWorkerIndex(env);
  return index === null ? { web: 3210, worker: 3211 } : { web: 3220 + index * 2, worker: 3221 + index * 2 };
}
const testWorkerIndex = testMode ? governedWorkerIndex() : null;
export const demoRoot = resolve(root, ".local", testMode ? "owner-demo-test" : "owner-demo",
  ...(testWorkerIndex === null ? [] : ["workers", String(testWorkerIndex)]));
export const demoStateRoot = resolve(demoRoot, "state");
export const demoInfrastructureRoot = resolve(demoRoot, "infrastructure");
export const demoEvidenceRoot = resolve(demoStateRoot, "private-evidence");
export const demoCredentialSheet = resolve(demoStateRoot, "OWNER_DEMO_ACCOUNTS.md");
export const demoManifest = resolve(demoStateRoot, "demo-manifest.json");
export const demoManifestVersion = 1;
export const demoCanonicalIdentities = resolve(demoInfrastructureRoot, "canonical-identities.json");
export const demoInfrastructureMarker = resolve(demoInfrastructureRoot, "ownership.json");
export const demoRuntimeMarker = resolve(demoInfrastructureRoot, "runtime.json");
export const demoCanonicalIdentityVersion = 3;
export const demoCanonicalFixtureVersion = 4;
export const demoEffectIdentityDigest = "26e0718d613403ee9751bda0c409af30f3869206362f30d757c384ede0d3adf1";
export const demoCanonicalIdentityDigest = "9b026c9f9167c00f119ad2eae741abf52018e8e42702e209923eb9d6516afa00";
export const demoMigrationChecksum = "4b58582a5e44ee879549c9ee18c016a568bd36ba1e0be4158b346fe4e429b63b";

const protectedNames = [
  "BM_DEMO_MODE", "BM_ENV", "NODE_ENV", "APP_ENV", "ENVIRONMENT", "VERCEL_ENV",
  "CI", "GITHUB_ACTIONS", "VERCEL", "BM_POSTGRES_PORT", "BM_INFRA_MODE", "BM_POSTGRES_BIN",
  "MIGRATION_DATABASE_URL", "DATABASE_URL", "WORKER_DATABASE_URL", "WEB_PORT", "WORKER_PORT",
  "WORKER_ENABLED", "PRIVATE_OBJECT_STORAGE_ROOT", "BETTER_AUTH_URL", "AUTH_RP_ID", "AUTH_RP_ORIGIN",
  "AUTH_MAIL_MODE", "BETTER_AUTH_SECRET", "AUTH_TEST_CAPTURE_TOKEN", "BM_GOVERNED_DEMO_TEST",
  "BM_OWNER_DEMO_MANIFEST", "BM_OWNER_DEMO_WORKER_INDEX"
];

function exactBoolean(env, name, { required = false } = {}) {
  const value = env[name];
  if (value === undefined) {
    if (required) throw new Error(`${name} must be exactly true.`);
    return undefined;
  }
  if (value !== "true" && value !== "false") throw new Error(`${name} must be exactly true or false when supplied.`);
  return value === "true";
}

function rejectDuplicateNames(env) {
  for (const expected of protectedNames) {
    const matches = Object.keys(env).filter((name) => name.toLowerCase() === expected.toLowerCase());
    if (matches.length > 1 || (matches.length === 1 && matches[0] !== expected)) {
      throw new Error(`Owner Demo refuses ambiguous or alternate-case environment name for ${expected}.`);
    }
  }
}

function worktreePort(base, span = 800) {
  const digest = createHash("sha256").update(resolve(root).toLowerCase()).digest();
  return base + digest.readUInt16BE(0) % span;
}

export const defaultDemoPorts = Object.freeze({
  database: worktreePort(55000),
  web: worktreePort(33000),
  worker: worktreePort(33000) + 1000
});

export function captureDemoCallerEnvironment(env = process.env) {
  rejectDuplicateNames(env);
  return Object.fromEntries(protectedNames.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));
}

export function assertDemoCallerEnvironment(env = process.env, { allowGovernedTest = false } = {}) {
  rejectDuplicateNames(env);
  if (governedDemoTestActive(env)) {
    if (!allowGovernedTest) throw new Error("The interactive Owner Demo commands refuse governed test mode.");
    return;
  }
  if (!exactBoolean(env, "BM_DEMO_MODE", { required: true })) throw new Error("Owner Demo requires BM_DEMO_MODE=true.");
  for (const name of ["BM_ENV", "NODE_ENV", "APP_ENV", "ENVIRONMENT", "VERCEL_ENV"]) {
    if (env[name] !== undefined && env[name] !== "development") throw new Error(`${name} must be exactly development when supplied.`);
  }
  for (const name of ["CI", "GITHUB_ACTIONS", "VERCEL"]) {
    if (exactBoolean(env, name) === true) throw new Error(`Owner Demo refuses to run while ${name}=true.`);
  }
}

export function assertDemoMigrationChecksum(contents) {
  const checksum = createHash("sha256").update(contents).digest("hex");
  if (checksum !== demoMigrationChecksum) {
    throw new Error("Migration 035 checksum mismatch; reset refused before destructive work.");
  }
  return checksum;
}

export function applyDemoEnvironment(env = process.env) {
  const caller = captureDemoCallerEnvironment(env);
  assertDemoCallerEnvironment(env);
  const databasePort = port(env.BM_POSTGRES_PORT ?? String(defaultDemoPorts.database), "BM_POSTGRES_PORT");
  const webPort = port(env.WEB_PORT ?? String(defaultDemoPorts.web), "WEB_PORT");
  const workerPort = port(env.WORKER_PORT ?? String(defaultDemoPorts.worker), "WORKER_PORT");
  const origin = `http://localhost:${webPort}`;
  const localPostgres = resolve(root, ".local", "postgresql-18.6", "pgsql", "bin");
  const sharedPostgres = resolve(root, "..", "business-management", ".local", "postgresql-18.6", "pgsql", "bin");
  const postgresBin = env.BM_POSTGRES_BIN ?? (existsSync(resolve(localPostgres, "pg_ctl.exe"))
    ? localPostgres : existsSync(resolve(sharedPostgres, "pg_ctl.exe")) ? sharedPostgres : undefined);
  const values = {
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
    WEB_PORT: String(webPort),
    WORKER_PORT: String(workerPort),
    WORKER_ENABLED: "true",
    PRIVATE_OBJECT_STORAGE_ROOT: demoEvidenceRoot,
    BETTER_AUTH_URL: origin,
    AUTH_RP_ID: "localhost",
    AUTH_RP_ORIGIN: origin,
    AUTH_MAIL_MODE: "capture",
    BM_OWNER_DEMO_MANIFEST: demoManifest,
    BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET ?? "bm-local-synthetic-secret-change-me-0000000000000000",
    AUTH_TEST_CAPTURE_TOKEN: env.AUTH_TEST_CAPTURE_TOKEN ?? "bm-owner-demo-test-capture-token-00000000"
  };
  for (const [name, value] of Object.entries(values)) {
    if (caller[name] !== undefined && caller[name] !== value) {
      throw new Error(`${name} conflicts with the isolated Owner Demo boundary.`);
    }
  }
  Object.assign(env, values);
  return env;
}

function inside(parent, child) {
  const value = relative(parent, child);
  return value !== "" && !value.startsWith("..") && !isAbsolute(value);
}

export async function assertDemoBoundary(env = process.env) {
  rejectDuplicateNames(env);
  if (env.BM_DEMO_MODE !== "true") throw new Error("Owner Demo requires BM_DEMO_MODE=true.");
  if (env.BM_ENV !== "development") throw new Error("Owner Demo requires the non-production development environment.");
  for (const name of ["CI", "GITHUB_ACTIONS", "VERCEL"]) {
    if (exactBoolean(env, name) === true) throw new Error(`Owner Demo refuses to run while ${name}=true.`);
  }
  for (const name of ["MIGRATION_DATABASE_URL", "DATABASE_URL", "WORKER_DATABASE_URL"]) {
    const url = databaseAddress(env[name], name);
    if (!isLoopback(url)) throw new Error(`${name} must use a loopback database host.`);
    if (!url.pathname.endsWith("_demo")) throw new Error(`${name} database name must end with _demo.`);
    if (url.pathname !== `/${demoDatabaseName}`) throw new Error(`${name} must target only ${demoDatabaseName}.`);
  }
  if (env.WEB_PORT !== String(defaultDemoPorts.web) || env.WORKER_PORT !== String(defaultDemoPorts.worker)) {
    throw new Error("Owner Demo web and worker ports must remain the isolated worktree-derived ports.");
  }
  for (const name of ["BETTER_AUTH_URL", "AUTH_RP_ORIGIN"]) {
    const url = new URL(env[name] ?? "");
    if (!isLoopback(url) || url.protocol !== "http:") throw new Error(`${name} must be a loopback HTTP origin.`);
  }
  if (env.AUTH_MAIL_MODE !== "capture") throw new Error("Owner Demo requires loopback OTP capture.");
  if (resolve(env.BM_OWNER_DEMO_MANIFEST ?? "") !== demoManifest) {
    throw new Error("Owner Demo manifest must remain at the canonical owner-demo state path.");
  }
  if (env.WORKER_ENABLED !== "true") throw new Error("Owner Demo worker must be enabled.");
  const evidence = resolve(env.PRIVATE_OBJECT_STORAGE_ROOT ?? "");
  const canonicalRoot = existsSync(demoRoot) ? realpathSync(demoRoot) : demoRoot;
  const canonicalEvidence = existsSync(evidence) ? realpathSync(evidence) : evidence;
  if (!isAbsolute(evidence) || !inside(canonicalRoot, canonicalEvidence) || canonicalEvidence !== demoEvidenceRoot) {
    throw new Error("Owner Demo evidence storage must be the isolated owner-demo state/private-evidence directory.");
  }
  const forbidden = ["production", "staging", "prod-secret", "live-secret"];
  const relevant = [env.BETTER_AUTH_URL, env.AUTH_RP_ORIGIN, env.DATABASE_URL, env.BETTER_AUTH_SECRET]
    .filter((value) => typeof value === "string").join("\n").toLowerCase();
  if (forbidden.some((value) => relevant.includes(value))) throw new Error("Owner Demo refuses production or staging configuration.");
  const migration = await readFile(resolve(root, "packages/database/migrations/035_bm013_foundation_followup.sql"));
  const checksum = assertDemoMigrationChecksum(migration);
  if (env.BM_POSTGRES_PORT !== String(defaultDemoPorts.database)) {
    throw new Error("Owner Demo database port must remain the isolated worktree-derived port.");
  }
  return { databasePort: port(env.BM_POSTGRES_PORT, "BM_POSTGRES_PORT"), checksum };
}

export async function assertGovernedDemoTestBoundary(env = process.env) {
  rejectDuplicateNames(env);
  if (!governedDemoTestActive(env)) throw new Error("Governed demo test token is missing or invalid.");
  if (env.BM_DEMO_MODE !== undefined) throw new Error("Governed demo tests must not enable interactive BM_DEMO_MODE.");
  if (env.BM_ENV !== "test" && env.BM_ENV !== "ci") throw new Error("Governed demo tests require BM_ENV=test or ci.");
  for (const name of ["MIGRATION_DATABASE_URL", "DATABASE_URL", "WORKER_DATABASE_URL"]) {
    const url = databaseAddress(env[name], name);
    if (!isLoopback(url) || !url.pathname.endsWith("_test")) throw new Error(`${name} must target a loopback test database.`);
  }
  const governedPorts = governedDemoPorts(env);
  if (env.WEB_PORT !== String(governedPorts.web) || env.WORKER_PORT !== String(governedPorts.worker)) {
    throw new Error("Governed demo test ports do not match the bounded worker allocation.");
  }
  if (resolve(env.PRIVATE_OBJECT_STORAGE_ROOT ?? "") !== demoEvidenceRoot) {
    throw new Error("Governed demo evidence must remain inside .local/owner-demo-test/state.");
  }
  if (resolve(env.BM_OWNER_DEMO_MANIFEST ?? "") !== demoManifest) {
    throw new Error("Governed demo manifest must remain at the canonical owner-demo-test state path.");
  }
  const migration = await readFile(resolve(root, "packages/database/migrations/035_bm013_foundation_followup.sql"));
  return { checksum: assertDemoMigrationChecksum(migration) };
}
