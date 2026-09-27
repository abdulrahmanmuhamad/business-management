import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import {
  bootstrapDatabaseVariables,
  databaseVariables,
  requireLocalInfrastructure,
  requireTestReset,
  validateEnvironment
} from "../../scripts/environment.mjs";
import { pnpmCommand } from "../../scripts/pnpm-command.mjs";

const local = parseEnv(readFileSync(".env.example", "utf8"));
const ci = { ...local, BM_ENV: "ci", CI: "true" };
const syntheticPrivateObjectStorageRoot = resolve("synthetic", "private-evidence");

describe("BM-006 environment and destructive-command boundaries", () => {
  it("launches Unix/Windows native pnpm directly and JavaScript wrappers with Node", () => {
    for (const path of ["/usr/local/bin/pnpm", "C:/tools/pnpm.exe"])
      expect(pnpmCommand(path)).toEqual({ command: path, args: [] });
    for (const path of ["/tools/pnpm.mjs", "/tools/pnpm.cjs", "C:/tools/pnpm.js"])
      expect(pnpmCommand(path)).toEqual({ command: process.execPath, args: [path] });
    expect(() => pnpmCommand("")).toThrow("through pnpm");
  });
  it.each(["development", "test", "ci"])("accepts explicit %s with all six synthetic credentials", (mode) => {
    expect(validateEnvironment({ ...local, BM_ENV: mode }).mode).toBe(mode);
  });
  it.each(databaseVariables)("rejects missing or empty %s without printing supplied credentials", (variable: string) => {
    for (const value of [undefined, ""]) expect(() => validateEnvironment({ ...ci, [variable]: value })).toThrow(variable);
  });
  it.each(bootstrapDatabaseVariables)("accepts optional %s but rejects malformed or shared bootstrap credentials", (variable: string) => {
    expect(validateEnvironment({ ...ci, [variable]: "" }).mode).toBe("ci");
    expect(() => validateEnvironment({ ...ci, [variable]: "postgresql://shared:shared@remote.invalid/bm_dev" })).toThrow();
    const runtimeVariable = variable === "BM_BOOTSTRAP_DATABASE_URL" ? "DATABASE_URL" : "TEST_DATABASE_URL";
    expect(() => validateEnvironment({ ...ci, [variable]: ci[runtimeVariable] })).toThrow("distinct");
  });
  it("rejects a shared database even with different URL strings and a loopback alias", () => {
    expect(() => validateEnvironment({ ...ci,
      TEST_MIGRATION_DATABASE_URL: "postgres://bm_test:bm_test@localhost:55432/bm_dev",
      TEST_DATABASE_URL: "postgres://bm_test_runtime:bm_test_runtime@localhost:55432/bm_dev",
      TEST_WORKER_DATABASE_URL: "postgres://bm_test_worker_runtime:bm_test_worker_runtime@localhost:55432/bm_dev"
    })).toThrow("must be separate");
  });
  it("rejects runtime credentials that can be confused with the migrator", () => {
    expect(() => validateEnvironment({ ...ci, DATABASE_URL: ci.MIGRATION_DATABASE_URL })).toThrow("must be distinct");
    expect(() => validateEnvironment({ ...ci, DATABASE_URL: ci.DATABASE_URL.replace(":bm_runtime@", ":bm_dev@") })).toThrow("must be distinct");
  });
  it("rejects different databases within a migrator/runtime pair", () => {
    expect(() => validateEnvironment({ ...ci, DATABASE_URL: ci.DATABASE_URL.replace("/bm_dev", "/other") })).toThrow("same database");
  });
  it.each(["https://example.invalid/db", "postgresql://user:do-not-log@remote.invalid/bm_dev", local.DATABASE_URL + "?host=remote.invalid"])(
    "rejects remote or override database configuration", (url) => {
      expect(() => validateEnvironment({ ...ci, DATABASE_URL: url })).toThrow();
      try { validateEnvironment({ ...ci, DATABASE_URL: url }); } catch (error) {
        expect(String(error)).not.toContain("do-not-log");
      }
    }
  );
  it("supports a global enabled worker with dedicated credentials and distinct ports", () => {
    expect(() => validateEnvironment({ ...ci, WORKER_ENABLED: "" })).toThrow("WORKER_ENABLED");
    expect(validateEnvironment({
      ...ci, WORKER_ENABLED: "true", PRIVATE_OBJECT_STORAGE_ROOT: syntheticPrivateObjectStorageRoot
    }).worker).toMatchObject({ enabled: true });
    expect(() => validateEnvironment({
      ...ci, WORKER_ENABLED: "true", PRIVATE_OBJECT_STORAGE_ROOT: "relative/private-evidence"
    })).toThrow("must be an absolute path");
    expect(() => validateEnvironment({ ...ci, WEB_PORT: "0" })).toThrow("WEB_PORT");
    expect(() => validateEnvironment({ ...ci, WEB_PORT: ci.WORKER_PORT })).toThrow("must be separate");
  });
  it("refuses CI running in a mislabeled development environment", () => {
    expect(() => validateEnvironment({ ...ci, BM_ENV: "development" })).toThrow("CI requires");
  });
  it("validates auth origin, RP binding, secrets and test-only OTP capture", () => {
    expect(validateEnvironment(ci).auth).toMatchObject({ rpID: "localhost", mailMode: "capture" });
    expect(() => validateEnvironment({ ...ci, BETTER_AUTH_SECRET: "short" })).toThrow("32 bytes");
    expect(() => validateEnvironment({ ...ci, AUTH_RP_ID: "example.invalid" })).toThrow("must match");
    expect(() => validateEnvironment({ ...ci, AUTH_RP_ORIGIN: "http://example.invalid" })).toThrow("must match");
  });
  it.each(["staging", "production"])("supports %s configuration shape while excluding test credentials and local tooling", (mode) => {
    const deployed = { ...local, BM_ENV: mode, TEST_DATABASE_URL: "", TEST_MIGRATION_DATABASE_URL: "",
      TEST_WORKER_DATABASE_URL: "", TEST_BOOTSTRAP_DATABASE_URL: "",
      BETTER_AUTH_SECRET: "s9IF3nlCyZ4G7vUdq2OPxLm0keTjW5aH8bNr6Qp1KcM",
      BETTER_AUTH_URL: "https://example.invalid", AUTH_RP_ID: "example.invalid",
      AUTH_RP_ORIGIN: "https://example.invalid", AUTH_MAIL_MODE: "external",
      AUTH_MAIL_FROM: "Laila 26 - Business Management <login@auth.laila26.com>",
      RESEND_API_KEY: "re_test_key_000000000000", AUTH_TEST_CAPTURE_TOKEN: "" };
    expect(validateEnvironment(deployed).mode).toBe(mode);
    expect(() => validateEnvironment({ ...deployed, BETTER_AUTH_URL: "" })).toThrow("BETTER_AUTH_URL");
    expect(() => validateEnvironment({ ...deployed,
      BETTER_AUTH_SECRET: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    })).toThrow("high-entropy");
    expect(() => validateEnvironment({ ...deployed, AUTH_MAIL_MODE: "capture" })).toThrow("OTP capture");
    expect(() => validateEnvironment({ ...deployed, AUTH_MAIL_FROM: "" })).toThrow("AUTH_MAIL_FROM");
    expect(() => validateEnvironment({ ...deployed, AUTH_MAIL_FROM: "login@auth.laila26.com" })).toThrow("AUTH_MAIL_FROM");
    expect(() => validateEnvironment({ ...deployed, RESEND_API_KEY: "" })).toThrow("RESEND_API_KEY");
    expect(() => validateEnvironment({ ...deployed, TEST_DATABASE_URL: local.TEST_DATABASE_URL })).toThrow("must not contain test");
    expect(() => requireLocalInfrastructure(deployed)).toThrow("Local infrastructure");
    expect(() => requireTestReset(deployed)).toThrow("Test reset");
  });
  it("only initializes the matching synthetic worktree configuration", () => {
    expect(requireLocalInfrastructure(local)).toBe(55432);
    expect(() => requireLocalInfrastructure(ci)).toThrow("Local infrastructure");
    expect(() => requireLocalInfrastructure({ ...local, BM_POSTGRES_PORT: "55433" })).toThrow("must match");
    expect(() => requireLocalInfrastructure({ ...local,
      MIGRATION_DATABASE_URL: local.MIGRATION_DATABASE_URL.replace("bm_dev:bm_dev", "bm_dev:custom")
    })).toThrow("must match");
  });
  it.each(["seed-demo.mjs", "reset-test.mjs", "dev-infra.mjs", "dev.mjs"])("%s rejects production before connecting or starting anything", (script) => {
    const child = spawnSync(process.execPath, [`scripts/${script}`], {
      env: { ...process.env, ...local, CI: "", BM_ENV: "production", TEST_DATABASE_URL: "", TEST_MIGRATION_DATABASE_URL: "",
        TEST_WORKER_DATABASE_URL: "", TEST_BOOTSTRAP_DATABASE_URL: "",
        BETTER_AUTH_SECRET: "s9IF3nlCyZ4G7vUdq2OPxLm0keTjW5aH8bNr6Qp1KcM",
        BETTER_AUTH_URL: "https://example.invalid", AUTH_RP_ID: "example.invalid",
        AUTH_RP_ORIGIN: "https://example.invalid", AUTH_MAIL_MODE: "external",
        AUTH_MAIL_FROM: "Laila 26 - Business Management <login@auth.laila26.com>",
        RESEND_API_KEY: "re_test_key_000000000000", AUTH_TEST_CAPTURE_TOKEN: "" },
      encoding: "utf8", timeout: 5000
    });
    expect(child.status).toBe(1);
    expect(child.stderr).toMatch(/Local infrastructure|Test reset|Development server/u);
  });
});
