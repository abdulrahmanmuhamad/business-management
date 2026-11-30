import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without types
import { checkRecording } from "../../scripts/check-recorded-replies.mjs";

// Plan W12 step 6: the browser suite's recorded API traffic is checked against openapi.json. These cases prove the
// check fails for each kind of disagreement and passes a faithful exchange.
const location = "5121fdeb-03c2-446b-b667-86bfe157e819";
function recording(entries: unknown[]) {
  const file = join(mkdtempSync(join(tmpdir(), "bm-contract-")), "api.jsonl");
  writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n"));
  return file;
}
const problemsOf = async (entries: unknown[]) => {
  const { problems } = await checkRecording(recording(entries));
  return [...problems.entries()].map(([key, texts]: [string, Set<string>]) => `${key}: ${[...texts].join(" | ")}`);
};

describe("recorded API replies against openapi.json", () => {
  it("passes replies and accepted requests that match", async () => {
    expect(await problemsOf([
      { method: "GET", url: `/api/v1/months/changes?location=${location}`, status: 401, contentType: "application/json", reply: { error: "unauthenticated" } },
      { method: "POST", url: "/api/v1/months/reopen", status: 425, contentType: "application/json", reply: { error: "copy_pending", message: "Saving." } }
    ])).toEqual([]);
  });
  it("fails a reply whose fields do not match", async () => {
    const found = await problemsOf([{ method: "POST", url: "/api/v1/months/reopen", status: 425, contentType: "application/json", reply: { error: 425 } }]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^POST \/months\/reopen: status 425 reply: .*data\/error must be string/u);
  });
  it("fails a status the contract does not list", async () => {
    expect(await problemsOf([{ method: "POST", url: "/api/v1/months/reopen", status: 418, contentType: "application/json", reply: {} }]))
      .toEqual([expect.stringMatching(/^POST \/months\/reopen: status 418 is not listed/u)]);
  });
  it("fails a content type the contract does not list", async () => {
    expect(await problemsOf([{ method: "POST", url: "/api/v1/months/reopen", status: 425, contentType: "text/html", reply: undefined }]))
      .toEqual([expect.stringMatching(/content type text\/html is not listed/u)]);
  });
  it("fails an accepted request that the request schema refuses", async () => {
    const found = await problemsOf([{ method: "POST", url: "/api/v1/cash/start", status: 200, contentType: "text/plain", request: { location_id: location, ones: "ten" } }]);
    expect(found).toEqual([expect.stringMatching(/^POST \/cash\/start: .*accepted request: .*ones must be integer/u)]);
  });
  it("names a path that no operation serves", async () => {
    expect(await problemsOf([{ method: "GET", url: "/api/v1/not-a-route", status: 404, contentType: "application/json", reply: {} }]))
      .toEqual([expect.stringMatching(/^GET \/api\/v1\/not-a-route: no operation/u)]);
  });
  // Post-#240 audit CP13: the exchanges the earlier check passed without checking.
  it("fails an empty reply where a JSON body is described (the empty 425)", async () => {
    expect(await problemsOf([{ method: "POST", url: "/api/v1/months/reopen", status: 425, contentType: "application/json" }]))
      .toEqual([expect.stringMatching(/reply is empty where a JSON body is described/u)]);
  });
  it("fails a reply without a content type where one is described", async () => {
    expect(await problemsOf([{ method: "POST", url: "/api/v1/months/reopen", status: 425, contentType: "", reply: { error: "copy_pending", message: "x" } }]))
      .toEqual([expect.stringMatching(/has no content type/u)]);
  });
  it("fails a JSON 500 or 405 the route wrote but the contract does not list, and counts the framework's own as exempt", async () => {
    const { problems, checked } = await checkRecording(recording([
      { method: "POST", url: "/api/v1/months/reopen", status: 500, contentType: "application/json", reply: { error: "boom" } },
      { method: "GET", url: "/api/v1/months/changes", status: 405, contentType: "application/json", reply: { error: "method" } },
      { method: "DELETE", url: "/api/v1/months/reopen", status: 405, contentType: "" },
      { method: "POST", url: "/api/v1/months/reopen", status: 500, contentType: "text/html" }
    ]));
    expect([...problems.keys()].sort()).toEqual(["GET /months/changes", "POST /months/reopen"]);
    expect(checked.exempt).toEqual({ "framework 405": 1, "framework 500": 1 });
  });
  it("counts a truncated or undecodable JSON reply as a failure, never as checked", async () => {
    const { problems, checked } = await checkRecording(recording([
      { method: "POST", url: "/api/v1/months/reopen", status: 425, contentType: "application/json", truncated: true },
      { method: "POST", url: "/api/v1/months/reopen", status: 409, contentType: "application/json", reply: { "x-bm-unparsed": true } }
    ]));
    expect(checked.incomplete).toBe(1);
    expect(checked.validated).toBe(0);
    expect([...(problems.get("POST /months/reopen") ?? [])].join(" | ")).toMatch(/incomplete: .*too large.*\| .*not valid JSON/u);
  });
});
