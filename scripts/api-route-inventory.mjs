// Audit ARCH-01 (plan R21): the list of every API route and method the web app serves, read from the route files.
// `node scripts/api-route-inventory.mjs` prints it as JSON; the contract check compares it with openapi.json.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const apiRoot = join(repoRoot, "apps/web/app/api");
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full));
    else if (entry.name === "route.ts") out.push(full);
  }
  return out;
}

/** The HTTP methods a route file exports, in every style the app uses. */
export function routeMethods(source) {
  const found = new Set();
  for (const match of source.matchAll(/export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b/gu)) found.add(match[1]);
  for (const match of source.matchAll(/export\s+const\s+(GET|POST|PUT|PATCH|DELETE)\b/gu)) found.add(match[1]);
  for (const match of source.matchAll(/export\s+const\s*\{([^}]*)\}/gu)) for (const name of match[1].split(",")) {
    const last = name.split(":").at(-1)?.trim(); if (METHODS.includes(last)) found.add(last);
  }
  for (const match of source.matchAll(/export\s*\{([^}]*)\}/gu)) for (const name of match[1].split(",")) {
    const last = name.split(/\s+as\s+/u).at(-1)?.trim(); if (METHODS.includes(last)) found.add(last);
  }
  return METHODS.filter((method) => found.has(method));
}

/** "/api/v1/locations/[locationId]/x" → "/locations/{locationId}/x" (OpenAPI paths are relative to /api/v1). */
export function openapiPath(file) {
  const dir = relative(apiRoot, dirname(file)).split("\\").join("/");
  const path = `/${dir}`.replace(/\[\.\.\.([^\]]+)\]/gu, "{$1}").replace(/\[([^\]]+)\]/gu, "{$1}");
  return path.startsWith("/v1/") ? path.slice(3) : path === "/v1" ? "/" : `/..${path}`;
}

export async function routeInventory() {
  const files = (await walk(apiRoot)).sort();
  const routes = [];
  for (const file of files) {
    const methods = routeMethods(await readFile(file, "utf8"));
    routes.push({ path: openapiPath(file), file: relative(repoRoot, file), methods });
  }
  return routes;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const routes = await routeInventory();
  process.stdout.write(`${JSON.stringify(routes, null, 2)}\n`);
}
