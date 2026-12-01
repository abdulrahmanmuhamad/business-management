// Audit ARCH-01 (plan R21): the list of every API route and method the web app serves, read from the route files.
// `node scripts/api-route-inventory.mjs` prints it as JSON; the contract check compares it with openapi.json.
import { readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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

/** Next.js route segment settings a route file may export besides its handlers. */
export const ROUTE_SETTINGS = new Set(["runtime", "dynamic", "dynamicParams", "revalidate", "fetchCache", "preferredRegion", "maxDuration", "experimental_ppr"]);

/**
 * The exports of each route file, resolved by the TypeScript compiler the repository already uses (plan W12 step 2):
 * named exports, aliases, `export { x as GET } from`, destructured exports and `export *` all resolve to their names.
 */
export function exportsOf(files, host) {
  const program = ts.createProgram({ rootNames: files, options: { allowJs: true, noEmit: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, skipLibCheck: true }, host });
  const checker = program.getTypeChecker();
  return new Map(files.map((file) => {
    const source = program.getSourceFile(file);
    const symbol = source === undefined ? undefined : checker.getSymbolAtLocation(source);
    // Post-#240 audit follow-up: only runtime values count. A type-only export (`export type GET = …`,
    // `export type { GET }`) or an ambient declaration (`export declare function GET…`) is not a handler.
    // Post-#252 audit follow-up: `export type * from "./x"` brings names in as types only. A name that reaches this file
    // only through such a star (not declared here, not named in an export, not in a value `export *`) is not a handler.
    const stars = source === undefined ? [] : source.statements.filter((d) => ts.isExportDeclaration(d) && d.exportClause === undefined && d.moduleSpecifier !== undefined);
    const valueStarNames = new Set(stars.filter((d) => !d.isTypeOnly).flatMap((d) => {
      const target = checker.getSymbolAtLocation(d.moduleSpecifier);
      return target === undefined ? [] : checker.getExportsOfModule(target).map((e) => e.name);
    }));
    const viaStarOnly = (item) => !(item.flags & ts.SymbolFlags.Alias) && (item.declarations ?? []).every((d) => d.getSourceFile() !== source);
    const runtime = (item) => {
      if (viaStarOnly(item) && !valueStarNames.has(item.name)) return false;
      if (item.flags & ts.SymbolFlags.Alias) {
        const declaration = item.declarations?.[0];
        if (declaration !== undefined && (ts.isTypeOnlyImportOrExportDeclaration?.(declaration) || declaration.isTypeOnly || declaration.parent?.parent?.isTypeOnly)) return false;
        item = checker.getAliasedSymbol(item);
      }
      if (!(item.flags & ts.SymbolFlags.Value)) return false;
      return !(item.declarations ?? []).every((d) => (ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Ambient) !== 0);
    };
    return [file, symbol === undefined ? [] : checker.getExportsOfModule(symbol).filter(runtime).map((item) => item.name)];
  }));
}

/** The HTTP methods a route file's source exports (used by the unit test on in-memory sources). */
export function routeMethods(source) {
  const file = "/virtual/route.ts";
  const host = ts.createCompilerHost({});
  const original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, language) => name === file ? ts.createSourceFile(name, source, language, true) : original(name, language);
  host.fileExists = (name) => name === file || ts.sys.fileExists(name);
  host.readFile = (name) => name === file ? source : ts.sys.readFile(name);
  const names = exportsOf([file], host).get(file);
  return METHODS.filter((method) => names.includes(method));
}

/** "/api/v1/locations/[locationId]/x" → "/locations/{locationId}/x" (OpenAPI paths are relative to /api/v1). */
export function openapiPath(file) {
  const dir = relative(apiRoot, dirname(file)).split("\\").join("/");
  const path = `/${dir}`.replace(/\[\.\.\.([^\]]+)\]/gu, "{$1}").replace(/\[([^\]]+)\]/gu, "{$1}");
  return path.startsWith("/v1/") ? path.slice(3) : path === "/v1" ? "/" : `/..${path}`;
}

export async function routeInventory() {
  const files = (await walk(apiRoot)).sort();
  const exported = exportsOf(files);
  return files.map((file) => {
    const names = exported.get(file) ?? [];
    return {
      path: openapiPath(file), file: relative(repoRoot, file),
      methods: METHODS.filter((method) => names.includes(method)),
      // Anything else a route file exports is neither a handler the contract knows nor a Next.js setting.
      unclassified: names.filter((name) => !METHODS.includes(name) && !ROUTE_SETTINGS.has(name)).sort()
    };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const routes = await routeInventory();
  process.stdout.write(`${JSON.stringify(routes, null, 2)}\n`);
}
