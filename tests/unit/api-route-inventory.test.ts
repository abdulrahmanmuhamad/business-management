import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without types
import { openapiPath, routeMethods } from "../../scripts/api-route-inventory.mjs";

// Post-#227 audit F15: the route inventory reads every method and export form the app can use.
describe("API route inventory", () => {
  it("reads every HTTP method a route handler can export", () => {
    expect(routeMethods("export async function GET() {}\nexport function HEAD() {}\nexport const OPTIONS = () => null;\nexport let PATCH = x;")).toEqual(["GET", "HEAD", "PATCH", "OPTIONS"]);
    expect(routeMethods("export { handler as POST, DELETE } from './x';\nexport const { PUT } = handlers;")).toEqual(["POST", "PUT", "DELETE"]);
    expect(routeMethods("export * from './x';")).toEqual([]);
  });
  it("maps any route file name to its OpenAPI path", () => {
    expect(openapiPath(`${process.cwd()}/apps/web/app/api/v1/locations/[locationId]/x/route.js`)).toBe("/locations/{locationId}/x");
  });
});
