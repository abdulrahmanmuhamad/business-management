import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { demoBoundaryActive, loopbackDemoRequest } from "../../apps/web/lib/demo-boundary";
import { clearCapturedOtps, listCapturedOtps, markCapturedOtpUsed, sendAuthenticationOtp } from "../../apps/web/lib/otp-transport";
import { applyDemoEnvironment, assertDemoBoundary, assertDemoMigrationChecksum, demoEvidenceRoot,
  demoManifest, defaultDemoPorts, demoMigrationChecksum } from "../../scripts/demo-boundary.mjs";

const safe = {
  BM_DEMO_MODE: "true", BM_ENV: "development", AUTH_MAIL_MODE: "capture",
  BM_POSTGRES_PORT: String(defaultDemoPorts.database),
  MIGRATION_DATABASE_URL: `postgresql://bm_demo:bm_demo@127.0.0.1:${defaultDemoPorts.database}/bm_owner_demo`,
  DATABASE_URL: `postgresql://bm_demo_runtime:bm_demo_runtime@127.0.0.1:${defaultDemoPorts.database}/bm_owner_demo`,
  WORKER_DATABASE_URL: `postgresql://bm_demo_worker_runtime:bm_demo_worker_runtime@127.0.0.1:${defaultDemoPorts.database}/bm_owner_demo`,
  BETTER_AUTH_URL: `http://127.0.0.1:${defaultDemoPorts.web}`, AUTH_RP_ORIGIN: `http://127.0.0.1:${defaultDemoPorts.web}`,
  WEB_PORT: String(defaultDemoPorts.web), WORKER_PORT: String(defaultDemoPorts.worker), WORKER_ENABLED: "true",
  PRIVATE_OBJECT_STORAGE_ROOT: demoEvidenceRoot, BM_OWNER_DEMO_MANIFEST: demoManifest,
  BETTER_AUTH_SECRET: "bm-local-synthetic-secret-change-me-0000000000000000"
} as NodeJS.ProcessEnv;

describe("Owner Demo fail-closed boundary", () => {
  it("accepts only the reviewed loopback demo shape", async () => {
    await expect(assertDemoBoundary({ ...safe })).resolves.toMatchObject({ checksum: demoMigrationChecksum });
    expect(demoBoundaryActive({ ...safe })).toBe(true);
  });

  it("validates caller intent before applying isolated defaults", () => {
    const caller = { BM_DEMO_MODE: "true" } as NodeJS.ProcessEnv;
    expect(applyDemoEnvironment(caller)).toMatchObject({ BM_ENV: "development",
      DATABASE_URL: safe.DATABASE_URL, PRIVATE_OBJECT_STORAGE_ROOT: demoEvidenceRoot });
    expect(() => applyDemoEnvironment({ BM_DEMO_MODE: "true", BM_ENV: "production" })).toThrow("BM_ENV");
    expect(() => applyDemoEnvironment({ BM_DEMO_MODE: "true", CI: "" })).toThrow("CI");
    expect(() => applyDemoEnvironment({ BM_DEMO_MODE: "true", DATABASE_URL: "postgresql://127.0.0.1/other" })).toThrow("DATABASE_URL");
  });

  it.each([
    ["missing demo mode", { BM_DEMO_MODE: "" }],
    ["production", { BM_ENV: "production" }],
    ["CI", { CI: "true" }],
    ["empty CI", { CI: "" }],
    ["alternate-case mode", { BM_DEMO_MODE: undefined, bm_demo_mode: "true" }],
    ["remote database", { DATABASE_URL: "postgresql://demo:demo@db.example.invalid/bm_owner_demo" }],
    ["database without suffix", { DATABASE_URL: "postgresql://demo:demo@127.0.0.1:55432/business" }],
    ["unsafe evidence root", { PRIVATE_OBJECT_STORAGE_ROOT: resolve(".local", "other") }],
    ["unsafe manifest path", { BM_OWNER_DEMO_MANIFEST: resolve(".local", "other", "demo-manifest.json") }],
    ["non-capture mail", { AUTH_MAIL_MODE: "external" }]
  ])("refuses %s", async (_label, change) => {
    await expect(assertDemoBoundary({ ...safe, ...change })).rejects.toThrow();
    expect(demoBoundaryActive({ ...safe, ...change })).toBe(false);
  });

  it("rejects a migration checksum mismatch", () => {
    expect(() => assertDemoMigrationChecksum(Buffer.from("changed migration"))).toThrow("checksum mismatch");
    const migration = readFileSync("packages/database/migrations/035_bm013_foundation_followup.sql");
    expect(assertDemoMigrationChecksum(migration)).toBe(demoMigrationChecksum);
  });

  it("requires a direct loopback request for demo pages", () => {
    expect(loopbackDemoRequest(new Headers({ host: "localhost:3200" }), { ...safe })).toBe(true);
    expect(loopbackDemoRequest(new Headers({ host: "localhost:3200", "x-forwarded-for": "127.0.0.1" }), { ...safe })).toBe(true);
    expect(loopbackDemoRequest(new Headers({ host: "example.invalid" }), { ...safe })).toBe(false);
    expect(loopbackDemoRequest(new Headers({ host: "localhost:3200", forwarded: "for=198.51.100.9" }), { ...safe })).toBe(false);
  });
});

describe("captured email OTP state", () => {
  const before = { BM_ENV: process.env.BM_ENV, AUTH_MAIL_MODE: process.env.AUTH_MAIL_MODE };
  afterEach(() => {
    vi.useRealTimers(); clearCapturedOtps();
    process.env.BM_ENV = before.BM_ENV; process.env.AUTH_MAIL_MODE = before.AUTH_MAIL_MODE;
  });

  it("shows current, used, and expired state without creating a password", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-21T12:00:00Z"));
    process.env.BM_ENV = "development"; process.env.AUTH_MAIL_MODE = "capture";
    await sendAuthenticationOtp({ email: "owner@harbor-demo.invalid", otp: "123456", type: "sign-in" });
    expect(listCapturedOtps()[0]).toMatchObject({ email: "owner@harbor-demo.invalid", state: "Ready" });
    markCapturedOtpUsed("owner@harbor-demo.invalid");
    expect(listCapturedOtps()[0]?.state).toBe("Used");
    clearCapturedOtps();
    await sendAuthenticationOtp({ email: "owner@harbor-demo.invalid", otp: "654321", type: "sign-in" });
    vi.advanceTimersByTime(300_001);
    expect(listCapturedOtps()[0]?.state).toBe("Expired");
  });
});
