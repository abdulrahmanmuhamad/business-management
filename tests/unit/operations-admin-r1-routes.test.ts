import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(path, "utf8");

describe("R1 production route wiring", () => {
  it("uses bounded database pages rather than complete projections followed by slicing", () => {
    const access = read("apps/web/app/api/v1/locations/[locationId]/access-setup/route.ts");
    const templates = read("apps/web/app/api/v1/locations/[locationId]/shift-templates/route.ts");
    const assignments = read("apps/web/app/api/v1/locations/[locationId]/assignments/route.ts");
    expect(access).toContain("pageLocationAccessSetup");
    expect(access).not.toContain("projectLocationAccessSetup");
    expect(templates).toContain("pageLocationShiftTemplates");
    expect(templates).not.toContain("listLocationShiftTemplates");
    expect(assignments).toContain("pageCurrentPublishedScheduleAssignments");
    expect(assignments).not.toContain("getCurrentPublishedScheduleProjection");
    expect(assignments).not.toMatch(/\.slice\(/u);
    for (const route of [access, templates, assignments]) {
      expect(route).toContain("parseBoundedCursor");
      expect(route).toContain("encodeBoundedCursor");
    }
  });

  it("uses one atomic preset command and location-authoritative occurrence conversion", () => {
    const administration = read("apps/web/app/administration/administration-client.tsx");
    const presetRoute = read("apps/web/app/api/v1/locations/[locationId]/access-setup/operations-preset/route.ts");
    const operations = read("apps/web/app/operations/operations-client.tsx");
    expect(administration).toContain("/access-setup/operations-preset");
    expect(administration).toContain("applied atomically");
    expect(administration).toContain("Restore Employee Defaults");
    expect(administration).toContain('includeCancel=kind==="employee"');
    expect(administration).not.toContain("Some bounded grants were saved");
    expect(presetRoute).toContain("applyLocationOperationsPreset");
    expect(presetRoute).toContain('body.kind === "employee" ? true : body.include_cancel');
    expect(operations).toContain("locationLocalDateTimeToInstant");
    expect(operations).toContain("formatInstantForLocationInput");
    expect(operations).not.toContain("toInstant(");
  });

  it("documents the new command and independently bounded collections", () => {
    const openapi = JSON.parse(read("docs/m0/contracts/openapi.json")) as {
      paths: Record<string, Record<string, unknown>>;
    };
    expect(openapi.paths["/locations/{locationId}/access-setup"]?.get).toBeDefined();
    expect(openapi.paths["/locations/{locationId}/access-setup/operations-preset"]?.post).toBeDefined();
    expect(openapi.paths["/locations/{locationId}/shift-templates"]?.get).toBeDefined();
    expect(openapi.paths["/locations/{locationId}/assignments"]?.get).toBeDefined();
  });
});
