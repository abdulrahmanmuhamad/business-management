// Audit ARCH-01 (plan R21): the list of every API route and method the web app serves, read from the route files.
// `node scripts/api-route-inventory.mjs` prints it as JSON; the contract check compares it with openapi.json.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const apiRoot = join(repoRoot, "apps/web/app/api");
// Every method a Next.js route handler can export (post-#227 audit F15).
export const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const ROUTE_FILES = new Set(["route.ts", "route.tsx", "route.js", "route.jsx", "route.mjs", "route.mts"]);

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full));
    else if (ROUTE_FILES.has(entry.name)) out.push(full);
  }
  return out;
}

/** The HTTP methods a route file exports, in every style the app uses. */
export function routeMethods(source) {
  const found = new Set();
  for (const match of source.matchAll(/export\s+(?:async\s+)?function\s+(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\b/gu)) found.add(match[1]);
  for (const match of source.matchAll(/export\s+(?:const|let|var)\s+(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\b/gu)) found.add(match[1]);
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
