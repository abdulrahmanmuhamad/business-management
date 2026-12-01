import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without types
import { exportsOf, openapiPath, routeInventory, routeMethods } from "../../scripts/api-route-inventory.mjs";

// Post-#227 audit F15 / plan W12: the route inventory reads every method and export form the app can use, with the
// TypeScript compiler rather than patterns over the text.
describe("API route inventory", () => {
  it("reads every HTTP method a route handler can export", () => {
    expect(routeMethods("export async function GET() {}\nexport function HEAD() {}\nexport const OPTIONS = () => null;\nexport let PATCH = (x: unknown) => x;")).toEqual(["GET", "HEAD", "PATCH", "OPTIONS"]);
    expect(routeMethods("const handler = () => null, DELETE = () => null; const handlers = { PUT: () => null };\nexport { handler as POST, DELETE };\nexport const { PUT } = handlers;")).toEqual(["POST", "PUT", "DELETE"]);
  });
  // Post-#240 audit follow-up: type-only and ambient exports are not handlers.
  it("does not count type-only or declared-only exports as handlers", () => {
    expect(routeMethods("export type GET = () => Response;\nexport interface POST { x: 1 }\nexport declare function PUT(): Response;\nexport async function DELETE() {}")).toEqual(["DELETE"]);
    expect(routeMethods("type H = () => Response;\nexport type { H as GET };\nexport const PATCH = () => null;")).toEqual(["PATCH"]);
  });
  it("follows export * and re-exports into the files that declare the handlers", () => {
    const dir = mkdtempSync(join(tmpdir(), "bm-routes-"));
    writeFileSync(join(dir, "handlers.ts"), "export async function GET() { return new Response(); }\nexport const PATCH = GET;\nexport const helper = 1;\n");
    writeFileSync(join(dir, "route.ts"), "export * from './handlers';\n");
    writeFileSync(join(dir, "alias.ts"), "export { GET as DELETE } from './handlers';\n");
    const found = exportsOf([join(dir, "route.ts"), join(dir, "alias.ts")]);
    expect(found.get(join(dir, "route.ts")).sort()).toEqual(["GET", "PATCH", "helper"]);
    expect(found.get(join(dir, "alias.ts"))).toEqual(["DELETE"]);
  });
  // Post-#252 audit follow-up: names that arrive only through `export type * from` are types, not handlers.
  it("does not count handlers re-exported with export type *", () => {
    const dir = mkdtempSync(join(tmpdir(), "bm-routes-"));
    writeFileSync(join(dir, "handlers.ts"), "export async function GET() { return new Response(); }\nexport const PATCH = GET;\n");
    writeFileSync(join(dir, "types.ts"), "export type * from './handlers';\n");
    writeFileSync(join(dir, "both.ts"), "export type * from './handlers';\nexport { PATCH } from './handlers';\n");
    const found = exportsOf([join(dir, "types.ts"), join(dir, "both.ts")]);
    expect(found.get(join(dir, "types.ts"))).toEqual([]);
    expect(found.get(join(dir, "both.ts"))).toEqual(["PATCH"]);
  });
  it("lists the app's route files with no export it cannot classify", async () => {
    const routes = await routeInventory();
    expect(routes.length).toBeGreaterThan(300);
    expect(routes.filter((route: { unclassified: string[] }) => route.unclassified.length > 0)).toEqual([]);
    expect(routes.find((route: { path: string }) => route.path === "/cash")?.methods).toEqual(["GET"]);
  });
  it("maps any route file name to its OpenAPI path", () => {
    expect(openapiPath(`${process.cwd()}/apps/web/app/api/v1/locations/[locationId]/x/route.js`)).toBe("/locations/{locationId}/x");
  });
});
