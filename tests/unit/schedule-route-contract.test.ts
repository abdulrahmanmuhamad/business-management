import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Operation = {
  readonly operationId?: string;
  readonly parameters?: readonly { readonly name?: string; readonly in?: string; readonly required?: boolean }[];
  readonly responses?: Record<string, unknown>;
};

const openapi = JSON.parse(readFileSync("docs/m0/contracts/openapi.json", "utf8")) as {
  readonly paths: Record<string, Record<string, Operation>>;
};

describe("schedule read-route OpenAPI alignment", () => {
  it("documents the implemented schedule-version GET with auth errors and both path parameters", () => {
    const operation = openapi.paths["/locations/{locationId}/schedules/{scheduleId}"]?.get;
    expect(operation?.operationId).toBe("getScheduleVersion");
    expect(operation?.parameters?.map((parameter) => [parameter.in, parameter.name, parameter.required])).toEqual([
      ["path", "locationId", true], ["path", "scheduleId", true]
    ]);
    expect(Object.keys(operation?.responses ?? {})).toEqual(expect.arrayContaining(["200", "401", "403", "404", "503"]));
  });

  it("documents the implemented template-list GET separately from template creation", () => {
    const path = openapi.paths["/locations/{locationId}/shift-templates"];
    expect(path?.get?.operationId).toBe("listLocationShiftTemplates");
    expect(path?.post?.operationId).toBe("createShiftTemplate");
    expect(Object.keys(path?.get?.responses ?? {})).toEqual(expect.arrayContaining(["200", "401", "403", "404", "503"]));
  });
});
