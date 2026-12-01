import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MONTH_REOPEN_RULES } from "../../apps/web/lib/month-reopen-rules";

// Post-#240 audit CP14 (plan R09): the contract's reviewed request rules and the route's own constants are one rule.
const rules = JSON.parse(readFileSync("docs/m0/contracts/request-rules.json", "utf8")) as Record<string, { required?: string[]; properties?: Record<string, Record<string, unknown>> }>;
const contract = JSON.parse(readFileSync("docs/m0/contracts/openapi.json", "utf8")) as { paths: Record<string, Record<string, { requestBody?: { content: Record<string, { schema: { required?: string[]; properties: Record<string, Record<string, unknown>> } }> } }>> };
const reopen = contract.paths["/months/reopen"]?.post?.requestBody?.content["application/json"]?.schema;

describe("reviewed request rules", () => {
  it("month reopen: the contract says what the route checks", () => {
    expect(rules["POST /months/reopen"]?.properties?.month?.pattern).toBe(MONTH_REOPEN_RULES.monthPattern);
    expect(rules["POST /months/reopen"]?.properties?.reason?.maxLength).toBe(MONTH_REOPEN_RULES.reasonMaxLength);
    expect(reopen?.properties.month?.pattern).toBe(MONTH_REOPEN_RULES.monthPattern);
    expect(reopen?.properties.reason?.maxLength).toBe(MONTH_REOPEN_RULES.reasonMaxLength);
    // Post-#252 audit CP14: the station id pattern is the route's own (either letter case, no "urn:uuid:" prefix).
    expect(reopen?.properties.locationId?.pattern).toBe(MONTH_REOPEN_RULES.locationPattern);
    // locationId is required and may be null (every station).
    expect(reopen?.required).toContain("locationId");
    expect(reopen?.properties.locationId?.type).toEqual(["string", "null"]);
  });
  it("every rule names a route body field that exists in the contract", () => {
    for (const [name, rule] of Object.entries(rules)) {
      if (name.startsWith("$")) continue;
      const [method, path] = name.split(" ");
      const schema = contract.paths[path ?? ""]?.[method?.toLowerCase() ?? ""]?.requestBody?.content["application/json"]?.schema;
      expect(schema, name).toBeDefined();
      for (const key of Object.keys(rule.properties ?? {})) expect(schema?.properties[key], `${name} ${key}`).toMatchObject(rule.properties?.[key] ?? {});
      for (const key of rule.required ?? []) expect(schema?.required, `${name} ${key}`).toContain(key);
    }
  });
});
