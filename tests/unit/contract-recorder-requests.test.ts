import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without types
import { checkRecording } from "../../scripts/check-recorded-replies.mjs";
// @ts-expect-error plain ESM script without types
import { startContractRecorder } from "../../scripts/contract-recorder.mjs";

// Post-#252 audit CP13: the real recorder in front of a controlled app that accepts every month reopen (a valid 200
// reply), then the real check on what was recorded. A required body that was missing, malformed, not JSON or too large
// to keep must never pass as checked; every exchange is in exactly one class.
const location = "5121fdeb-03c2-446b-b667-86bfe157e819";
let app: http.Server, appPort = 0;
beforeAll(async () => {
  app = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      if (request.method === "HEAD" || request.method === "OPTIONS") { response.writeHead(204); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ reopened: [{ id: location, location_id: location }] }));
    });
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  appPort = (app.address() as { port: number }).port;
});
afterAll(async () => { await new Promise((resolve) => app.close(resolve)); });

async function record(requests: { method?: string; contentType?: string; body?: Buffer | string }[]) {
  const file = join(mkdtempSync(join(tmpdir(), "bm-recorder-")), "api.jsonl");
  const recorder = await startContractRecorder({ listenHost: "127.0.0.1", listenPort: 0, targetHost: "127.0.0.1", targetPort: appPort, file });
  // listenPort 0: find the port the recorder took.
  const port = await new Promise<number>((resolve) => {
    const probe = http.createServer(); probe.listen(0, "127.0.0.1", () => { const p = (probe.address() as { port: number }).port; probe.close(() => resolve(p)); });
  });
  await recorder.close();
  const live = await startContractRecorder({ listenHost: "127.0.0.1", listenPort: port, targetHost: "127.0.0.1", targetPort: appPort, file });
  for (const r of requests) {
    const headers: Record<string, string> = r.contentType === undefined ? {} : { "content-type": r.contentType };
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/months/reopen`, { method: r.method ?? "POST", headers, ...(r.body === undefined ? {} : { body: r.body }) });
    await response.arrayBuffer();
  }
  await live.close();
  const check = await checkRecording(file);
  return { ...check, lines: readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)), messages: [...(check.problems.get("POST /months/reopen") ?? [])].join(" | ") };
}
const valid = JSON.stringify({ locationId: location, month: "2026-10-01", reason: "Fix the numbers", managersMayFix: false });
const total = (checked: { validated: number; incomplete: number; failed: number; exempt: Record<string, number> }) =>
  checked.validated + checked.incomplete + checked.failed + Object.values(checked.exempt).reduce((sum, n) => sum + n, 0);

describe("recorded request bodies (real recorder, real check)", () => {
  it("checks a valid body and passes it", async () => {
    const { checked, problems, lines } = await record([{ contentType: "application/json", body: valid }]);
    expect(lines[0]?.requestBody).toMatchObject({ state: "parsed", contentType: "application/json" });
    expect(problems.size).toBe(0);
    expect(checked).toMatchObject({ observed: 1, validated: 1, requests: 1 });
  });
  it("fails an accepted reopen with no body (it used to pass with nothing checked)", async () => {
    const { checked, messages, lines } = await record([{ contentType: "application/json" }]);
    expect(lines[0]?.requestBody).toMatchObject({ state: "absent", bytes: 0 });
    expect(messages).toMatch(/accepted with no request body where one is required/u);
    expect(checked).toMatchObject({ observed: 1, failed: 1, validated: 0, requests: 0 });
  });
  it("marks an accepted 17 MiB body incomplete instead of passing it", async () => {
    const { checked, messages, lines } = await record([{ contentType: "application/json", body: Buffer.alloc(17 * 1024 * 1024, 0x20) }]);
    expect(lines[0]?.requestBody).toMatchObject({ state: "truncated" });
    expect(lines[0]?.request).toBeUndefined();
    expect(messages).toMatch(/incomplete: accepted request body was too large to record/u);
    expect(checked).toMatchObject({ observed: 1, incomplete: 1, validated: 0 });
  });
  it("fails malformed JSON, a non-JSON body, JSON null and an empty object", async () => {
    const { checked, messages } = await record([
      { contentType: "application/json", body: "{not json" },
      { contentType: "text/plain", body: valid },
      { contentType: "application/json", body: "null" },
      { contentType: "application/json", body: "{}" }
    ]);
    expect(messages).toMatch(/accepted a malformed JSON request body/u);
    expect(messages).toMatch(/accepted a non-JSON request body/u);
    expect(messages).toMatch(/accepted request: .*must be object/u);
    expect(messages).toMatch(/accepted request: .*must have required property/u);
    expect(checked).toMatchObject({ observed: 4, failed: 4, validated: 0 });
  });
  it("counts HEAD and OPTIONS by name, and every exchange in exactly one class", async () => {
    const { checked } = await record([{ method: "HEAD" }, { method: "OPTIONS" }, { contentType: "application/json", body: valid }, { contentType: "application/json" }]);
    expect(checked.exempt).toEqual({ "framework HEAD": 1, "framework OPTIONS": 1 });
    expect(total(checked)).toBe(checked.observed);
    expect(checked.observed).toBe(4);
  });
  it("needs the body itself from a recording made before request states were written", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "bm-recorder-")), "old.jsonl");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(file, JSON.stringify({ method: "POST", url: "/api/v1/months/reopen", status: 200, contentType: "application/json", reply: { reopened: [] } }));
    const { checked } = await checkRecording(file);
    expect(checked).toMatchObject({ incomplete: 1, validated: 0 });
  });
});
