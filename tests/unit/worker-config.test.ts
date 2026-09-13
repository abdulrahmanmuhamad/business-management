import { describe, expect, it } from "vitest";
import { parseWorkerConfig } from "../../apps/worker/src/config.js";

const enabled = {
  WORKER_ENABLED: "true", WORKER_TENANT_ID: "00000000-0000-4000-8000-000000000001",
  WORKER_DATABASE_URL: "postgresql://synthetic:synthetic@127.0.0.1/bm_test"
};
describe("explicit worker configuration", () => {
  it("accepts valid enabled configuration", () => {
    expect(parseWorkerConfig(enabled)).toMatchObject({ enabled: true, tenantId: enabled.WORKER_TENANT_ID });
  });
  it.each([undefined, "", "TRUE", "0"])("rejects absent or ambiguous enable flag %s", (flag) => {
    expect(() => parseWorkerConfig({ ...enabled, WORKER_ENABLED: flag })).toThrow("WORKER_ENABLED");
  });
  it.each([undefined, "", "not-a-uuid"])("rejects enabled worker with missing/invalid tenant %s", (tenant) => {
    expect(() => parseWorkerConfig({ ...enabled, WORKER_TENANT_ID: tenant })).toThrow("WORKER_TENANT_ID");
  });
  it.each([undefined, "", "https://example.invalid"])("rejects enabled worker database %s", (database) => {
    expect(() => parseWorkerConfig({ ...enabled, WORKER_DATABASE_URL: database })).toThrow("WORKER_DATABASE_URL");
  });
  it("requires intentional disabled mode but no processing credentials in it", () => {
    expect(parseWorkerConfig({ WORKER_ENABLED: "false" })).toEqual({ enabled: false, port: 3001, pollInterval: 250 });
  });
  it.each(["0", "-1", "250ms", "NaN", "60001"])("rejects invalid polling interval %s", (interval) => {
    expect(() => parseWorkerConfig({ ...enabled, WORKER_POLL_INTERVAL_MS: interval })).toThrow("WORKER_POLL_INTERVAL_MS");
  });
});
