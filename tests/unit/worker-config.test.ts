import { describe, expect, it } from "vitest";
import { parseWorkerConfig } from "../../apps/worker/src/config.js";
import { resolve } from "node:path";

const enabled = {
  WORKER_ENABLED: "true",
  WORKER_DATABASE_URL: "postgresql://synthetic:synthetic@127.0.0.1/bm_test",
  PRIVATE_OBJECT_STORAGE_ROOT: resolve(".local/synthetic-worker-evidence")
};
describe("explicit worker configuration", () => {
  it('requires paired absolute local OCR runtime paths and rejects synthetic/OCR ambiguity',()=>{
    const python=resolve('.local/python/python.exe'),packages=resolve('.local/rapidocr');
    expect(parseWorkerConfig({...enabled,PNC_OCR_PYTHON:python,PNC_OCR_PACKAGES:packages})).toMatchObject({pncOcrPython:python,pncOcrPackages:packages});
    expect(()=>parseWorkerConfig({...enabled,PNC_OCR_PYTHON:python})).toThrow('PNC OCR');
    expect(()=>parseWorkerConfig({...enabled,PNC_OCR_PYTHON:'https://example.invalid/python',PNC_OCR_PACKAGES:packages})).toThrow('PNC OCR');
    expect(()=>parseWorkerConfig({...enabled,PNC_OCR_PYTHON:python,PNC_OCR_PACKAGES:packages,PNC_SYNTHETIC:'true',BM_ENV:'test'})).toThrow('PNC OCR');
  });
  it("accepts valid enabled configuration", () => {
    expect(parseWorkerConfig(enabled)).toMatchObject({ enabled: true });
  });
  it.each([undefined, "", "TRUE", "0"])("rejects absent or ambiguous enable flag %s", (flag) => {
    expect(() => parseWorkerConfig({ ...enabled, WORKER_ENABLED: flag })).toThrow("WORKER_ENABLED");
  });
  it.each([undefined, "", "https://example.invalid"])("rejects enabled worker database %s", (database) => {
    expect(() => parseWorkerConfig({ ...enabled, WORKER_DATABASE_URL: database })).toThrow("WORKER_DATABASE_URL");
  });
  it.each([undefined, "", "relative/path"])("rejects enabled worker private storage root %s", (root) => {
    expect(() => parseWorkerConfig({ ...enabled, PRIVATE_OBJECT_STORAGE_ROOT: root }))
      .toThrow("PRIVATE_OBJECT_STORAGE_ROOT");
  });
  it("requires intentional disabled mode but no processing credentials in it", () => {
    expect(parseWorkerConfig({ WORKER_ENABLED: "false" })).toEqual({ enabled: false, port: 3001, pollInterval: 250 });
  });
  it.each(["0", "-1", "250ms", "NaN", "60001"])("rejects invalid polling interval %s", (interval) => {
    expect(() => parseWorkerConfig({ ...enabled, WORKER_POLL_INTERVAL_MS: interval })).toThrow("WORKER_POLL_INTERVAL_MS");
  });
});
