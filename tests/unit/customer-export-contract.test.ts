import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExportRefused, exportRefusedResponse } from "../../apps/web/lib/export-budget";
import { checkRecording } from "../../scripts/check-recorded-replies.mjs";

const location = "5121fdeb-03c2-446b-b667-86bfe157e819";
const downloads = ["/accountant/download", "/accountant/package", "/months/copy",
  `/locations/${location}/fuel-ledger/export`, `/locations/${location}/pos/report/export`,
  `/reports/${location}/download`];
describe("shared export runtime refusals and complete API responses", () => {
  it("validates the actual refusal bodies/statuses for all six download families", async () => {
    const errors = ["quota", "tenant_busy", "lease_lost", "unavailable", "access_denied", "too_large", "cancelled"] as const;
    const records = [];
    for (const url of downloads) for (const kind of errors) {
      const response = exportRefusedResponse(new ExportRefused(kind, 37));
      if (response === null) throw new Error("Expected an export refusal");
      records.push({ method: "GET", url: `/api/v1${url}`, status: response.status, contentType: "application/json", reply: await response.json() });
    }
    const root = mkdtempSync(join(tmpdir(), "bm-export-contract-")), file = join(root,"refusals.jsonl");
    try {
      writeFileSync(file,records.map(row=>JSON.stringify(row)).join("\n"));
      const checked = await checkRecording(file);
      expect([...checked.problems]).toEqual([]);
      expect(checked.checked.validated).toBe(records.length);
    } finally { rmSync(root,{recursive:true,force:true}); }
  });
  it("describes signed-in admission failures and preserves the final file producers' media types", () => {
    const contract = JSON.parse(readFileSync("docs/m0/contracts/openapi.json","utf8"));
    for (const url of downloads) {
      const path = url.replaceAll(location,url.startsWith("/reports/")?"{reportId}":"{locationId}");
      const operation = contract.paths[path].get;
      expect(operation.responses["429"]).toBeDefined(); expect(operation.responses["499"]).toBeDefined();
      expect(operation.responses["503"].content["application/json"].schema).toBeDefined();
      if (path !== "/reports/{reportId}/download") expect(operation.responses["200"].content).not.toHaveProperty("*/*");
    }
  });
});
