// Post-#227 audit F15 / plan W12: the OpenAPI entries for routes that had only an inventory line are written from the
// route code itself, with the TypeScript compiler the repository already uses.
//
// For each such operation this reads the handler (following re-exports and the shared lib/*-routes.ts helpers) and
// records what the code actually does:
//   - every JSON reply and its status, typed from the value passed to Response.json or to a local reply helper;
//   - file and redirect replies (new Response(body, …), Response.redirect);
//   - the error replies' real shape (some routes answer {error}, others {code, request_id, message});
//   - query parameters read with searchParams.get/getAll/has, request headers read with headers.get, and the
//     Idempotency-Key header when idempotencyKey(request) is used;
//   - the request body: JSON, form or raw bytes, and for JSON the fields read from it, with the type each check
//     accepts (strictObjectBody's allowed keys make the object closed);
//   - which authority checks run (signed-in session, same-origin, business rate limit).
//
// `node scripts/api-contract-from-code.mjs --write` rewrites docs/m0/contracts/openapi.json and its generated copy.
// `node scripts/api-contract-from-code.mjs --check` (run by contracts:check in CI) fails when the code and the
// contract disagree, so a changed reply type, field or status needs the contract regenerated in the same change.
import ts from "typescript";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const webRoot = resolve(repoRoot, "apps/web");
const canonicalPath = resolve(repoRoot, "docs/m0/contracts/openapi.json");
const generatedPath = resolve(repoRoot, "packages/contracts/src/generated/openapi.json");
export const LEVEL = "code";
const LEVELS = new Set(["inventory", LEVEL]);
const PREFIX = "Code";

function createProgram(files) {
  const config = ts.getParsedCommandLineOfConfigFile(resolve(webRoot, "tsconfig.json"), {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic(diagnostic) { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); }
  });
  return ts.createProgram({ rootNames: files, options: { ...config.options, incremental: false, tsBuildInfoFile: undefined } });
}

const inWeb = (node) => { const file = node?.getSourceFile?.()?.fileName; return file !== undefined && resolve(file).startsWith(webRoot + sep) && !file.includes(`${sep}node_modules${sep}`); };

export function deriveContract(document) {
  const operations = [];
  for (const [path, item] of Object.entries(document.paths)) for (const [method, operation] of Object.entries(item)) {
    if (!LEVELS.has(operation?.["x-bm-contract-level"])) continue;
    const file = operation["x-bm-source"] ?? operation.description?.match(/Served by `([^`]+)`/u)?.[1];
    if (file === undefined) throw new Error(`${method.toUpperCase()} ${path}: no route file recorded`);
    operations.push({ path, method, file, operation });
  }
  const program = createProgram([...new Set(operations.map((entry) => resolve(repoRoot, entry.file)))]);
  const checker = program.getTypeChecker();
  aliasChecker = checker;
  const components = new Components(checker, document);
  const results = [];
  for (const entry of operations) results.push({ ...entry, derived: deriveOperation(program, checker, components, entry) });
  return { results, schemas: components.schemas };
}

// ---------- TypeScript type → JSON Schema ----------

class Components {
  constructor(checker, document) {
    this.checker = checker; this.schemas = {}; this.byType = new Map();
    this.taken = new Set(Object.keys(document.components?.schemas ?? {}).filter((name) => !name.startsWith(PREFIX)));
  }
  name(type, symbol) {
    if (this.byType.has(type)) return this.byType.get(type);
    const base = `${PREFIX}${symbol.name.replace(/[^A-Za-z0-9]/gu, "")}`;
    let name = base, n = 2;
    while (this.taken.has(name)) name = `${base}${n++}`;
    this.taken.add(name); this.byType.set(type, name);
    return name;
  }
  schema(type, depth = 0) {
    const c = this.checker, f = type.flags;
    if (depth > 24) return { description: "Nested too deeply to describe here." };
    if (f & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return {};
    if (f & ts.TypeFlags.Never) return { not: {} };
    if (f & ts.TypeFlags.StringLiteral) return { type: "string", const: type.value };
    if (f & ts.TypeFlags.NumberLiteral) return { type: "number", const: type.value };
    if (f & ts.TypeFlags.BooleanLiteral) return { type: "boolean", const: c.typeToString(type) === "true" };
    if (f & (ts.TypeFlags.String | ts.TypeFlags.TemplateLiteral)) return { type: "string" };
    if (f & ts.TypeFlags.Number) return { type: "number" };
    if (f & ts.TypeFlags.Boolean) return { type: "boolean" };
    if (f & ts.TypeFlags.Null) return { type: "null" };
    if (f & (ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral)) return { description: "Not representable as JSON." };
    if (f & ts.TypeFlags.Union) return this.union(type.types.filter((t) => !(t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void))), depth);
    if (f & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) return {};
    if (c.isArrayType(type)) return { type: "array", items: this.schema(c.getTypeArguments(type)[0], depth + 1) };
    if (c.isTupleType(type)) {
      const items = c.getTypeArguments(type).map((t) => this.schema(t, depth + 1));
      return { type: "array", prefixItems: items, minItems: type.target?.minLength ?? items.length, maxItems: items.length };
    }
    const symbolName = type.symbol?.name;
    if (symbolName === "Date") return { type: "string", format: "date-time" };
    if (["Uint8Array", "Buffer", "ArrayBuffer", "ReadableStream", "Blob"].includes(symbolName)) return { description: "Not representable as JSON." };
    if (f & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) {
      const named = this.namedSymbol(type);
      if (named !== undefined) {
        const name = this.name(type, named);
        if (!(name in this.schemas)) {
          this.schemas[name] = {};
          const body = this.object(type, depth);
          const declaration = named.declarations?.[0];
          if (declaration !== undefined) body["x-bm-from-code"] = `${relative(repoRoot, declaration.getSourceFile().fileName).split(sep).join("/")}#${named.name}`;
          this.schemas[name] = body;
        }
        return { $ref: `#/components/schemas/${name}` };
      }
      return this.object(type, depth);
    }
    return {};
  }
  namedSymbol(type) {
    const alias = type.aliasSymbol;
    if (alias !== undefined && (type.aliasTypeArguments ?? []).length === 0 && inWeb(alias.declarations?.[0]) || alias !== undefined && (type.aliasTypeArguments ?? []).length === 0 && fromDatabase(alias)) return alias;
    const symbol = type.symbol;
    if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Interface && !(type.objectFlags & ts.ObjectFlags.Reference && (this.checker.getTypeArguments(type) ?? []).length > 0) && (inWeb(symbol.declarations?.[0]) || fromDatabase(symbol))) return symbol;
    return undefined;
  }
  object(type, depth) {
    const c = this.checker, properties = {}, required = [];
    if (c.getSignaturesOfType(type, ts.SignatureKind.Call).length > 0) return { description: "Not representable as JSON." };
    for (const property of c.getPropertiesOfType(type)) {
      const declaration = property.valueDeclaration ?? property.declarations?.[0];
      const propertyType = c.getTypeOfSymbol(property);
      if (c.getSignaturesOfType(propertyType, ts.SignatureKind.Call).length > 0 && !(propertyType.flags & ts.TypeFlags.Union)) continue;
      const optional = (property.flags & ts.SymbolFlags.Optional) !== 0 || (propertyType.flags & ts.TypeFlags.Union && propertyType.types.some((t) => t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)));
      const onlyUndefined = propertyType.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void);
      if (onlyUndefined) continue;
      const schema = this.schema(propertyType, depth + 1);
      const doc = declaration === undefined ? "" : ts.displayPartsToString(property.getDocumentationComment(c)).trim();
      properties[property.name] = doc === "" ? schema : withDescription(schema, doc);
      if (!optional) required.push(property.name);
    }
    const out = { type: "object", properties };
    if (required.length > 0) out.required = required;
    const indexes = c.getIndexInfosOfType(type).filter((info) => info.keyType.flags & ts.TypeFlags.String);
    if (indexes.length > 0) out.additionalProperties = this.schema(indexes[0].type, depth + 1);
    return out;
  }
  union(types, depth) {
    const c = this.checker;
    if (types.length === 0) return {};
    const bools = types.filter((t) => t.flags & ts.TypeFlags.BooleanLiteral);
    let rest = types.filter((t) => !(t.flags & ts.TypeFlags.BooleanLiteral));
    const parts = [];
    if (bools.length === 2) parts.push({ type: "boolean" }); else for (const b of bools) parts.push(this.schema(b, depth));
    const strings = rest.filter((t) => t.flags & ts.TypeFlags.StringLiteral);
    const numbers = rest.filter((t) => t.flags & ts.TypeFlags.NumberLiteral);
    rest = rest.filter((t) => !(t.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral)));
    if (strings.length > 1) parts.push({ type: "string", enum: strings.map((t) => t.value).sort() }); else if (strings.length === 1) parts.push(this.schema(strings[0], depth));
    if (numbers.length > 1) parts.push({ type: "number", enum: numbers.map((t) => t.value).sort((a, b) => a - b) }); else if (numbers.length === 1) parts.push(this.schema(numbers[0], depth));
    for (const t of rest) parts.push(this.schema(t, depth + 1));
    const unique = [];
    for (const part of parts) if (!unique.some((u) => JSON.stringify(u) === JSON.stringify(part))) unique.push(part);
    if (unique.some((u) => Object.keys(u).length === 0)) return {};
    if (unique.length === 1) return unique[0];
    const nullable = unique.findIndex((u) => u.type === "null" && Object.keys(u).length === 1);
    if (unique.length === 2 && nullable >= 0) {
      const other = unique[1 - nullable];
      if (typeof other.type === "string" && other.$ref === undefined) {
        const merged = { ...other, type: [other.type, "null"] };
        if (other.enum !== undefined) merged.enum = [...other.enum, null];
        if (other.const !== undefined) { Reflect.deleteProperty(merged, "const"); merged.enum = [other.const, null]; }
        return merged;
      }
    }
    void c;
    return { anyOf: unique };
  }
}
const fromDatabase = (symbol) => { const file = symbol.declarations?.[0]?.getSourceFile().fileName ?? ""; return file.includes(`${sep}packages${sep}database${sep}`) || file.includes(`${sep}@bm${sep}database${sep}`); };
const withDescription = (schema, description) => schema.$ref !== undefined ? { allOf: [schema], description } : { ...schema, description };

// ---------- reading a handler ----------

const isResponseCall = (node, name) => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === name && /(^|\.)(Next)?Response$/u.test(node.expression.expression.getText());
const isNewResponse = (node) => ts.isNewExpression(node) && /(^|\.)(Next)?Response$/u.test(node.expression.getText());
const literalNumber = (node) => node !== undefined && ts.isNumericLiteral(node) ? Number(node.text) : undefined;
function contentTypesOf(checker, node) {
  if (literalString(node) !== undefined) return [literalString(node)];
  if (ts.isParenthesizedExpression(node)) return contentTypesOf(checker, node.expression);
  if (ts.isConditionalExpression(node)) return [...new Set([...contentTypesOf(checker, node.whenTrue), ...contentTypesOf(checker, node.whenFalse)])];
  if (ts.isIdentifier(node)) { const d = declarationOf(checker, node); if (d !== undefined && ts.isVariableDeclaration(d) && d.initializer !== undefined) return contentTypesOf(checker, d.initializer); }
  const type = checker.getTypeAtLocation(node);
  const parts = type.flags & ts.TypeFlags.Union ? type.types : [type];
  if (parts.every((t) => t.flags & ts.TypeFlags.StringLiteral)) return parts.map((t) => t.value);
  return ["*/*"];
}
/** strictObjectBody(body.grant, …): a nested object of the body, by its path. */
function nestedBodyPath(checker, node, bodyVariables) {
  let target = node;
  while (target !== undefined && (ts.isAwaitExpression(target) || ts.isParenthesizedExpression(target) || ts.isAsExpression(target))) target = target.expression;
  if (target === undefined || !ts.isCallExpression(target) || !/strictObjectBody$|objectBody$/u.test(target.expression.getText())) return undefined;
  target = target.arguments[0];
  while (target !== undefined && (ts.isParenthesizedExpression(target) || ts.isAsExpression(target) || ts.isNonNullExpression(target))) target = target.expression;
  if (target === undefined || !(ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))) return undefined;
  const owner = target.expression, key = ts.isPropertyAccessExpression(target) ? target.name.text : literalString(target.argumentExpression);
  if (key === undefined || !ts.isIdentifier(owner)) return undefined;
  const prefix = bodyVariables.get(checker.getSymbolAtLocation(owner));
  return prefix === undefined ? undefined : [...prefix, key];
}
function closeKeys(bodies, prefix, keys, exact) {
  const at = prefix.join(".");
  bodies.closed.set(at, [...new Set([...(bodies.closed.get(at) ?? []), ...keys])]);
  if (exact) { const set = bodies.exact.get(at) ?? new Set(); for (const key of keys) set.add(key); bodies.exact.set(at, set); }
}
/** The statuses an expression can be: a number, either arm of ?:, or the numbers a local status function returns. */
function statusNumbers(checker, node, depth = 0) {
  if (node === undefined || depth > 3) return [];
  if (literalNumber(node) !== undefined) return [literalNumber(node)];
  if (ts.isParenthesizedExpression(node)) return statusNumbers(checker, node.expression, depth);
  if (ts.isConditionalExpression(node)) return [...new Set([...statusNumbers(checker, node.whenTrue, depth), ...statusNumbers(checker, node.whenFalse, depth)])];
  if (ts.isCallExpression(node)) {
    const fn = functionOf(declarationOf(checker, node.expression));
    if (fn === undefined || !ts.isFunctionLike(fn) || !inWeb(fn)) return [];
    const found = new Set();
    const visit = (child) => {
      if (ts.isReturnStatement(child) && child.expression !== undefined) for (const n of statusNumbers(checker, child.expression, depth + 1)) found.add(n);
      if (ts.isNumericLiteral(child)) { const n = Number(child.text); if (n >= 100 && n < 600 && Number.isInteger(n)) found.add(n); }
      ts.forEachChild(child, visit);
    };
    visit(fn.body ?? fn);
    return [...found];
  }
  return [];
}
/** "a,b,c" (or a const holding it) as a list of body keys. */
function keyList(checker, node) {
  if (node === undefined) return undefined;
  let text = node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
  if (text === undefined && ts.isIdentifier(node)) { const d = declarationOf(checker, node); if (d !== undefined && ts.isVariableDeclaration(d) && d.initializer !== undefined && (ts.isStringLiteral(d.initializer) || ts.isNoSubstitutionTemplateLiteral(d.initializer))) text = d.initializer.text; }
  if (text === undefined || !/^[A-Za-z_][A-Za-z0-9_]*(,[A-Za-z_][A-Za-z0-9_]*)*$/u.test(text)) return undefined;
  return text.split(",");
}
const literalString = (node) => node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;

function declarationOf(checker, expression) {
  let symbol = checker.getSymbolAtLocation(expression);
  if (symbol === undefined) return undefined;
  if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  return symbol.valueDeclaration ?? symbol.declarations?.[0];
}
let aliasChecker;
function functionOf(node, depth = 0) {
  if (node === undefined || depth > 5) return undefined;
  if (ts.isVariableDeclaration(node)) {
    const init = node.initializer;
    // `const error = reportError;` names a function declared elsewhere.
    if (init !== undefined && aliasChecker !== undefined && (ts.isIdentifier(init) || ts.isPropertyAccessExpression(init))) {
      let symbol = aliasChecker.getSymbolAtLocation(init);
      if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) symbol = aliasChecker.getAliasedSymbol(symbol);
      const target = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      if (target !== undefined && target !== node) return functionOf(target, depth + 1) ?? init;
    }
    return init;
  }
  return ts.isFunctionLike(node) ? node : undefined;
}
function initProperty(init, name) {
  if (init === undefined || !ts.isObjectLiteralExpression(init)) return undefined;
  for (const property of init.properties) {
    if (ts.isPropertyAssignment(property) && property.name.getText().replace(/["']/gu, "") === name) return property.initializer;
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) return property.name;
  }
  return undefined;
}
const parameterIndex = (fn, node) => node !== undefined && ts.isIdentifier(node) ? (fn.parameters ?? []).findIndex((p) => ts.isIdentifier(p.name) && p.name.text === node.text) : -1;
const parameterDefault = (fn, index) => literalNumber(fn.parameters?.[index]?.initializer);

/** How a local helper replies: which parameter is the body (or a callback whose result is), and where the status comes from. */
function sinkOf(checker, fn, seen = new Set()) {
  if (fn === undefined || !ts.isFunctionLike(fn) || !inWeb(fn)) return undefined;
  if (fn.__bmSink !== undefined) return fn.__bmSink || undefined;
  if (seen.has(fn)) return undefined; seen.add(fn);
  let found;
  const visit = (node) => {
    if (found !== undefined) return;
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      let bodyArg, statusFrom;
      if (isResponseCall(node, "json")) { bodyArg = node.arguments[0]; statusFrom = (n) => initProperty(node.arguments[1], "status") ?? n; }
      else {
        const inner = sinkOf(checker, functionOf(declarationOf(checker, node.expression)), seen);
        if (inner !== undefined) { bodyArg = node.arguments[inner.body]; statusFrom = () => inner.status !== undefined ? node.arguments[inner.status] : undefined; }
      }
      if (bodyArg !== undefined) {
        let body = parameterIndex(fn, bodyArg), thunk = false;
        if (body < 0 && ts.isAwaitExpression(bodyArg) && ts.isCallExpression(bodyArg.expression)) { body = parameterIndex(fn, bodyArg.expression.expression); thunk = body >= 0; }
        if (body >= 0) {
          const statusNode = statusFrom(undefined);
          const status = parameterIndex(fn, statusNode);
          found = { body, thunk, status: status >= 0 ? status : undefined, fixed: literalNumber(statusNode), fallback: status >= 0 ? parameterDefault(fn, status) : undefined };
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body ?? fn);
  fn.__bmSink = found ?? false;
  return found;
}

// Follow constant aliases only when their URL was built from a real incoming
// Request.url. A provider URL's search parameters are not incoming API fields.
function constantQueryInitializer(checker, node) {
  const declaration = declarationOf(checker, node);
  return declaration !== undefined && ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent)
    && (declaration.parent.flags & ts.NodeFlags.Const) !== 0 ? declaration.initializer : undefined;
}
export function incomingSearchParams(checker, node, seen = new Set()) {
  if (node === undefined || seen.has(node)) return false;
  seen.add(node);
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return incomingSearchParams(checker, node.expression, seen);
  if (ts.isIdentifier(node)) {
    return incomingSearchParams(checker, constantQueryInitializer(checker, node), seen);
  }
  return ts.isPropertyAccessExpression(node) && node.name.text === "searchParams" && incomingUrl(checker, node.expression, seen);
}
function incomingUrl(checker, node, seen) {
  if (node === undefined || seen.has(node)) return false;
  seen.add(node);
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return incomingUrl(checker, node.expression, seen);
  if (ts.isIdentifier(node)) {
    return incomingUrl(checker, constantQueryInitializer(checker, node), seen);
  }
  if (!ts.isNewExpression(node) || node.expression.getText() !== "URL") return false;
  let input = node.arguments?.[0];
  const inputs = new Set();
  while (input !== undefined && ts.isIdentifier(input) && !inputs.has(input)) {
    inputs.add(input);
    input = constantQueryInitializer(checker, input);
  }
  if (input === undefined || !ts.isPropertyAccessExpression(input) || input.name.text !== "url") return false;
  const type = checker.getTypeAtLocation(input.expression);
  return (type.isUnion() ? type.types : [type]).some(part => ["Request", "NextRequest"].includes(part.getSymbol()?.name));
}

function methodCondition(checker, node, method, seen = new Set()) {
  if (node === undefined || seen.has(node)) return undefined;
  seen.add(node);
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return methodCondition(checker, node.expression, method, seen);
  if (ts.isIdentifier(node)) return methodCondition(checker, constantQueryInitializer(checker, node), method, seen);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = methodCondition(checker, node.operand, method, seen); return inner === undefined ? undefined : !inner;
  }
  if (!ts.isBinaryExpression(node)) return undefined;
  const operator = node.operatorToken.kind;
  if ([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(operator)) {
    const a = methodCondition(checker, node.left, method, new Set(seen)), b = methodCondition(checker, node.right, method, new Set(seen));
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return a === false || b === false ? false : a === true && b === true ? true : undefined;
    return a === true || b === true ? true : a === false && b === false ? false : undefined;
  }
  const methodAccess = expression => {
    if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== "method") return false;
    const type = checker.getTypeAtLocation(expression.expression);
    return (type.isUnion() ? type.types : [type]).some(part => ["Request", "NextRequest"].includes(part.getSymbol()?.name));
  };
  const other = methodAccess(node.left) ? literalString(node.right) : methodAccess(node.right) ? literalString(node.left) : undefined;
  if (other === undefined) return undefined;
  if ([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken].includes(operator)) return method === other;
  if ([ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(operator)) return method !== other;
  return undefined;
}
/** A shared handler's GET-only branch does not declare query input on POST/PUT. */
export function queryReadForMethod(checker, node, method) {
  for (let child = node, parent = node.parent; parent !== undefined; child = parent, parent = parent.parent) {
    if (ts.isIfStatement(parent)) {
      const condition = methodCondition(checker, parent.expression, method);
      if (child === parent.thenStatement && condition === false || child === parent.elseStatement && condition === true) return false;
    } else if (ts.isConditionalExpression(parent)) {
      const condition = methodCondition(checker, parent.condition, method);
      if (child === parent.whenTrue && condition === false || child === parent.whenFalse && condition === true) return false;
    } else if (ts.isBinaryExpression(parent) && child === parent.right) {
      const condition = methodCondition(checker, parent.left, method);
      if (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && condition === false
          || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken && condition === true) return false;
    }
  }
  return true;
}

function deriveOperation(program, checker, components, entry) {
  const source = program.getSourceFile(resolve(repoRoot, entry.file));
  const moduleSymbol = checker.getSymbolAtLocation(source);
  let exported = checker.getExportsOfModule(moduleSymbol).find((symbol) => symbol.name === entry.method.toUpperCase());
  if (exported === undefined) throw new Error(`${entry.file} does not export ${entry.method.toUpperCase()}`);
  if (exported.flags & ts.SymbolFlags.Alias) exported = checker.getAliasedSymbol(exported);
  let handler = functionOf(exported.valueDeclaration ?? exported.declarations?.[0]);
  // `export const GET = cashGET;` names a handler declared elsewhere.
  for (let hops = 0; handler !== undefined && !ts.isFunctionLike(handler) && hops < 5; hops += 1) {
    handler = ts.isIdentifier(handler) || ts.isPropertyAccessExpression(handler) ? functionOf(declarationOf(checker, handler)) : undefined;
  }
  if (handler === undefined || !ts.isFunctionLike(handler)) throw new Error(`${entry.file}: ${entry.method.toUpperCase()} is not a function the contract can read`);

  const replies = [], raw = [], redirects = [], errorStatuses = new Set(), query = new Map(), headers = new Set(), authority = new Set();
  const bodies = { json: false, form: false, bytes: false, fields: new Map(), closed: new Map(), exact: new Map(), formFields: new Set() };
  const visited = new Set();
  const addReply = (node, statusNode, fallbackStatus, isHandler) => {
    const type = checker.getTypeAtLocation(node);
    if (!isHandler && (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) return;
    const statuses = statusNumbers(checker, statusNode);
    if (statuses.length === 0) replies.push({ type, status: fallbackStatus, node });
    else for (const status of statuses) replies.push({ type, status, node });
  };
  const bodyVariables = new Map(), formVariables = new Set();

  const visitFunction = (fn, isHandler) => {
    if (fn === undefined || visited.has(fn)) return; visited.add(fn);
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText();
        // Response.json(body) inside a reply helper's own definition is that helper, not a reply of its own.
        const helperParameter = isResponseCall(node, "json") && node.arguments[0] !== undefined && ts.isIdentifier(node.arguments[0]) &&
          (() => { const d = declarationOf(checker, node.arguments[0]); return d !== undefined && ts.isParameter(d); })();
        if (helperParameter) { /* described where the helper is called */ }
        else if (isResponseCall(node, "json") && node.arguments[0] !== undefined) {
          // A status given but decided at run time (a helper's parameter) is classified by the reply's shape.
          const statusNode = initProperty(node.arguments[1], "status");
          addReply(node.arguments[0], statusNode, statusNode === undefined ? 200 : undefined, isHandler);
        }
        else if (isResponseCall(node, "redirect")) redirects.push(literalNumber(node.arguments[1]) ?? 307);
        else {
          const declaration = declarationOf(checker, node.expression);
          const fnNode = functionOf(declaration);
          const sink = sinkOf(checker, fnNode);
          if (sink !== undefined && node.arguments[sink.body] !== undefined) {
            const arg = node.arguments[sink.body];
            const statusNode = sink.status !== undefined ? node.arguments[sink.status] : undefined;
            const fallback = literalNumber(statusNode) ?? sink.fixed ?? (statusNode === undefined ? sink.fallback ?? 200 : undefined);
            for (const status of statusNumbers(checker, statusNode)) if (status >= 400) errorStatuses.add(status);
            if (sink.thunk) {
              const signature = checker.getSignaturesOfType(checker.getTypeAtLocation(arg), ts.SignatureKind.Call)[0];
              if (signature !== undefined) {
                const awaited = checker.getAwaitedType(signature.getReturnType()) ?? signature.getReturnType();
                if (isHandler || !(awaited.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) {
                  const statuses = statusNumbers(checker, statusNode);
                  for (const status of statuses.length === 0 ? [fallback] : statuses) replies.push({ type: awaited, status, node: arg });
                }
              }
            } else addReply(arg, statusNode, fallback, isHandler);
            visitFunction(fnNode, false);
          } else if (fnNode !== undefined && inWeb(fnNode)) visitFunction(fnNode, false);
          if (/^(requireSameOrigin|requireSameOriginRead)$/u.test(callee)) authority.add("same-origin");
          if (/authenticatedContext$/u.test(callee)) authority.add("session");
          if (/RateLimit$/u.test(callee)) authority.add("rate-limit");
          if (/(^|\.)idempotencyKey$/u.test(callee)) headers.add("Idempotency-Key");
          const queryMethod = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined;
          if ((/searchParams\.(get|getAll|has)$/u.test(callee) || ["get", "getAll", "has"].includes(queryMethod) && incomingSearchParams(checker, node.expression.expression))
              && literalString(node.arguments[0]) !== undefined && queryReadForMethod(checker, node, entry.method.toUpperCase())) {
            const name = literalString(node.arguments[0]);
            query.set(name, query.get(name) === "array" || queryMethod === "getAll" ? "array" : "string");
          }
          if (/headers\.get$/u.test(callee) && !/response|reply|upstream/iu.test(callee) && literalString(node.arguments[0]) !== undefined) headers.add(literalString(node.arguments[0]).toLowerCase());
          if (/(^|\.)(json)$/u.test(callee) && /request|req\b/iu.test(callee)) bodies.json = true;
          if (/readPosJson$|jsonBody$|readJsonBody$|readJson$/u.test(callee)) bodies.json = true;
          if (/(request|req)\.formData$/iu.test(callee)) bodies.form = true;
          if (/(request|req)\.(arrayBuffer|blob|text)$/iu.test(callee)) bodies.bytes = true;
          if (/strictObjectBody$/u.test(callee) && node.arguments[1] !== undefined && ts.isArrayLiteralExpression(node.arguments[1])) {
            bodies.json = true;
            const prefix = nestedBodyPath(checker, node, bodyVariables) ?? [];
            closeKeys(bodies, prefix, node.arguments[1].elements.map(literalString).filter((key) => key !== undefined), false);
          }
        }
      }
      if (ts.isPropertyAccessExpression(node) && /^(request|req)$/u.test(node.expression.getText()) && node.name.text === "body") bodies.bytes = true;
      // keys(input, "a,b,c"): the body must have exactly these keys (a third list names keys that may be left out).
      if (ts.isCallExpression(node) && node.arguments.length >= 2 && ts.isIdentifier(node.arguments[0]) && bodyVariables.has(checker.getSymbolAtLocation(node.arguments[0]))) {
        const target = functionOf(declarationOf(checker, node.expression));
        const list = keyList(checker, node.arguments[1]);
        if (target !== undefined && inWeb(target) && list !== undefined && /Object\.keys\(/u.test(target.getText())) {
          const prefix = bodyVariables.get(checker.getSymbolAtLocation(node.arguments[0])) ?? [];
          closeKeys(bodies, prefix, list, true); closeKeys(bodies, prefix, keyList(checker, node.arguments[2]) ?? [], false);
        }
      }
      // Object.keys(body).sort().join(",") !== "a,b,c"
      if (ts.isBinaryExpression(node) && /^Object\.keys\(\s*(\w+)\s*\)\.sort\(\)\.join\(/u.test(node.left.getText())) {
        const owner = node.left.getText().match(/^Object\.keys\(\s*(\w+)/u)[1];
        const list = keyList(checker, node.right);
        const ownerNode = node.left.expression?.expression?.expression?.expression?.arguments?.[0];
        if (list !== undefined && (ownerNode === undefined || bodyVariables.has(checker.getSymbolAtLocation(ownerNode)) || /^(body|input)$/u.test(owner))) {
          bodies.json = true;
          closeKeys(bodies, ownerNode === undefined ? [] : bodyVariables.get(checker.getSymbolAtLocation(ownerNode)) ?? [], list, true);
        }
      }
      if (isNewResponse(node)) {
        const init = node.arguments?.[1];
        // A streamed wrapper `new Response(body, response)` preserves an
        // existing response's status/media/headers. Describe its original
        // producer rather than inventing an extra 200 binary media type.
        if (init !== undefined && checker.getTypeAtLocation(init).symbol?.name === "Response") return;
        const statusNode = initProperty(init, "status");
        // `partial ? 206 : 200` (review H4): each branch is a status the reply can have.
        const branches = statusNode !== undefined && ts.isConditionalExpression(statusNode) ? [literalNumber(statusNode.whenTrue), literalNumber(statusNode.whenFalse)] : [];
        const status = branches.length > 0 && branches.every((value) => value !== undefined) ? branches : literalNumber(statusNode);
        let headerInit = initProperty(init, "headers");
        if (headerInit !== undefined && ts.isIdentifier(headerInit)) { const d = declarationOf(checker, headerInit); if (d !== undefined && ts.isVariableDeclaration(d)) headerInit = d.initializer; }
        const typeNode = initProperty(headerInit, "content-type") ?? initProperty(headerInit, "Content-Type");
        // A type chosen at run time (a stored file's own type) is any type; ?: branches list each one.
        const contentTypes = typeNode === undefined ? (headerInit === undefined ? ["application/octet-stream"] : ["*/*"]) : contentTypesOf(checker, typeNode);
        const statuses = Array.isArray(status) ? status : [status];
        for (const each of statuses) {
          if (node.arguments?.[0] !== undefined && node.arguments[0].kind !== ts.SyntaxKind.NullKeyword) for (const contentType of contentTypes) raw.push({ status: each ?? 200, contentType });
          else if (each !== undefined) raw.push({ status: each, empty: true });
        }
      }
      if (ts.isCallExpression(node) && inWeb(declarationOf(checker, node.expression))) for (const arg of node.arguments) { const s = literalNumber(arg); if (s !== undefined && s >= 400 && s < 600) errorStatuses.add(s); }
      if (ts.isPropertyAssignment(node) && node.name.getText() === "status") { const s = literalNumber(node.initializer); if (s !== undefined && s >= 400) errorStatuses.add(s); }
      if (ts.isArrayLiteralExpression(node) && node.elements.length >= 2) { const s = literalNumber(node.elements[0]); if (s !== undefined && s >= 400 && s < 600 && literalString(node.elements[1]) !== undefined) errorStatuses.add(s); }
      if (ts.isVariableDeclaration(node) && node.initializer !== undefined && ts.isIdentifier(node.name)) {
        const text = node.initializer.getText();
        const symbol = checker.getSymbolAtLocation(node.name);
        const nested = nestedBodyPath(checker, node.initializer, bodyVariables);
        if (nested !== undefined) bodyVariables.set(symbol, nested);
        else if (/strictObjectBody\(|jsonBody\(|readPosJson\(|request\.json\(|\bbody\(request\)|parse[A-Za-z]*Body\(/u.test(text) && !/formData/u.test(text)) bodyVariables.set(symbol, []);
        if (/formData\(/u.test(text)) formVariables.add(symbol);
      }
      ts.forEachChild(node, visit);
    };
    visit(fn.body ?? fn);
  };
  visitFunction(handler, true);
  // Body fields are read in the handler itself and in the helpers it calls with the body.
  // A helper called with the body (parseXBody(body)) reads it through its own parameter.
  for (let changed = true; changed;) {
    changed = false;
    for (const fn of visited) {
      const visit = (node) => {
        if (ts.isCallExpression(node)) node.arguments.forEach((arg, index) => {
          if (!ts.isIdentifier(arg) || !bodyVariables.has(checker.getSymbolAtLocation(arg))) return;
          const target = functionOf(declarationOf(checker, node.expression));
          const parameter = target !== undefined && ts.isFunctionLike(target) && inWeb(target) ? target.parameters?.[index] : undefined;
          if (parameter !== undefined && ts.isIdentifier(parameter.name)) {
            const symbol = checker.getSymbolAtLocation(parameter.name);
            if (!bodyVariables.has(symbol)) { bodyVariables.set(symbol, bodyVariables.get(checker.getSymbolAtLocation(arg))); changed = true; if (!visited.has(target)) visited.add(target); }
          }
        });
        ts.forEachChild(node, visit);
      };
      visit(fn.body ?? fn);
    }
  }
  for (const fn of visited) collectFields(checker, fn, bodyVariables, formVariables, bodies);

  return { replies: classify(checker, components, replies, errorStatuses), raw, redirects, query, headers, authority, bodies };
}

const ERROR_KEYS = new Set(["error", "code", "message", "request_id", "requestId", "retry_after", "retryAfter", "reason", "constraint", "details", "field", "fields"]);
function looksLikeError(checker, type) {
  const properties = checker.getPropertiesOfType(type).map((p) => p.name);
  return properties.length > 0 && properties.every((name) => ERROR_KEYS.has(name)) && (properties.includes("error") || properties.includes("code"));
}

function classify(checker, components, replies, errorStatuses) {
  const success = new Map(), errors = [];
  for (const reply of replies) {
    const error = reply.status !== undefined ? reply.status >= 400 : looksLikeError(checker, reply.type);
    if (error) { errors.push(reply); if (reply.status !== undefined) errorStatuses.add(reply.status); continue; }
    const status = reply.status ?? 200;
    if (!success.has(status)) success.set(status, []);
    success.get(status).push(components.schema(reply.type));
  }
  const byStatus = new Map(), common = [];
  const add = (list, schema) => { if (!list.some((s) => JSON.stringify(s) === JSON.stringify(schema))) list.push(schema); };
  for (const reply of errors) {
    const schema = literalCodes(components.schema(reply.type), reply.node);
    if (reply.status === undefined) add(common, schema);
    else { if (!byStatus.has(reply.status)) byStatus.set(reply.status, []); add(byStatus.get(reply.status), schema); }
  }
  const merge = (list) => list.length === 0 ? undefined : list.length === 1 ? list[0] : mergeErrorSchemas(list);
  /** The error shape for a status: the replies written with that status, and those whose status is decided at run time. */
  const errorSchema = (status) => { const list = [...(byStatus.get(status) ?? [])]; for (const s of common) add(list, s); return merge(list); };
  return { success, errorSchema, errorStatuses };
}
/** Machine-readable error codes written as literals ({ error: "copy_pending" }) are kept as constants. */
function literalCodes(schema, node) {
  if (node === undefined || !ts.isObjectLiteralExpression(node) || schema.type !== "object") return schema;
  const out = structuredClone(schema);
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const name = property.name.getText().replace(/["']/gu, ""), value = literalString(property.initializer);
    if (["error", "code"].includes(name) && value !== undefined && out.properties[name] !== undefined) out.properties[name] = { type: "string", const: value };
  }
  return out;
}
/** Error replies built from literal codes differ only in their constants; describe them as one shape with those values. */
function mergeErrorSchemas(schemas) {
  const objects = schemas.filter((s) => s.type === "object");
  if (objects.length !== schemas.length) return { anyOf: schemas };
  const properties = {}, required = new Set(objects[0].required ?? []);
  for (const s of objects) for (const r of [...required]) if (!(s.required ?? []).includes(r)) required.delete(r);
  for (const s of objects) for (const [name, p] of Object.entries(s.properties)) {
    const current = properties[name];
    if (current === undefined) { properties[name] = p; continue; }
    if (JSON.stringify(current) === JSON.stringify(p)) continue;
    const values = (x) => x.const !== undefined ? [x.const] : x.enum;
    const typeOf = (x) => Array.isArray(x.type) ? x.type[0] : x.type;
    if (typeOf(current) === typeOf(p) && values(current) !== undefined && values(p) !== undefined) {
      const merged = [...new Set([...values(current), ...values(p)])];
      properties[name] = { type: current.type, enum: merged.sort() }; continue;
    }
    if (typeOf(current) === typeOf(p) && typeOf(p) !== undefined && (values(current) !== undefined || values(p) !== undefined) && current.$ref === undefined && p.$ref === undefined) { properties[name] = { type: current.type }; continue; }
    properties[name] = { anyOf: [current, p].filter((x, i, all) => all.findIndex((y) => JSON.stringify(y) === JSON.stringify(x)) === i) };
  }
  const out = { type: "object", properties };
  if (required.size > 0) out.required = [...required];
  return out;
}

// ---------- request body fields ----------

function collectFields(checker, fn, bodyVariables, formVariables, bodies) {
  const prefixOf = (node) => ts.isIdentifier(node) ? bodyVariables.get(checker.getSymbolAtLocation(node)) : undefined;
  const isBody = (node) => prefixOf(node) !== undefined;
  const visit = (node) => {
    let owner, key;
    if (ts.isPropertyAccessExpression(node) && isBody(node.expression)) { owner = node.expression; key = node.name.text; }
    if (ts.isElementAccessExpression(node) && isBody(node.expression)) { owner = node.expression; key = literalString(node.argumentExpression); }
    if (owner !== undefined && key !== undefined) noteField(checker, bodies.fields, [...prefixOf(owner), key].join("."), node);
    if (ts.isCallExpression(node) && /\.get$/u.test(node.expression.getText()) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && formVariables.has(checker.getSymbolAtLocation(node.expression.expression))) {
      const name = literalString(node.arguments[0]); if (name !== undefined) bodies.formFields.add(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body ?? fn);
}
function noteField(checker, fields, key, access) {
  const info = fields.get(key) ?? { kinds: new Set(), values: new Set(), optional: false, formats: new Set() };
  fields.set(key, info);
  // A field is required when a check on it feeds a guard that refuses the request (see guarded()).
  const guard = () => { if (branchOnly(access)) info.optional = true; else { info.checked = true; if (guarded(access)) info.guarded = true; } };
  let node = access, parent = access.parent;
  while (parent !== undefined && (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent))) { node = parent; parent = parent.parent; }
  if (parent === undefined) return;
  // typeof body.x === "string"
  if (ts.isTypeOfExpression(parent)) {
    const compare = parent.parent;
    if (compare !== undefined && ts.isBinaryExpression(compare)) {
      const t = literalString(compare.right) ?? literalString(compare.left); if (t !== undefined) info.kinds.add(t);
      const rejects = [ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(compare.operatorToken.kind);
      if (rejects) guard(); else info.optional = true;
    }
    return;
  }
  if (ts.isBinaryExpression(parent)) {
    const other = parent.left === node ? parent.right : parent.left;
    const op = parent.operatorToken.kind;
    const equality = [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(op);
    if (equality && other.kind === ts.SyntaxKind.UndefinedKeyword || equality && ts.isIdentifier(other) && other.text === "undefined") { info.optional = true; return; }
    if (equality && other.kind === ts.SyntaxKind.NullKeyword) { info.values.add(null); return; }
    if (equality && literalString(other) !== undefined) { info.values.add(literalString(other)); guard(); return; }
    if (equality && (other.kind === ts.SyntaxKind.TrueKeyword || other.kind === ts.SyntaxKind.FalseKeyword)) { info.kinds.add("boolean"); return; }
    if (op === ts.SyntaxKind.QuestionQuestionToken) { info.optional = true; return; }
  }
  if (ts.isCallExpression(parent) && parent.arguments[0] === node) {
    const callee = parent.expression.getText();
    if (/Number\.is(Safe)?Integer$/u.test(callee)) { info.kinds.add("integer"); guard(); return; }
    if (/Number\.isFinite$/u.test(callee)) { info.kinds.add("number"); guard(); return; }
    if (/Array\.isArray$/u.test(callee)) { info.kinds.add("array"); guard(); return; }
    if (/\.includes$/u.test(callee) && ts.isPropertyAccessExpression(parent.expression) && ts.isArrayLiteralExpression(parent.expression.expression)) {
      for (const element of parent.expression.expression.elements) { const v = literalString(element); if (v !== undefined) info.values.add(v); }
      guard(); return;
    }
    if (/^(String|Number|Boolean)$/u.test(callee)) {
      const wrapper = parent.parent;
      if (wrapper !== undefined && ts.isCallExpression(wrapper) && /\.includes$/u.test(wrapper.expression.getText()) && ts.isPropertyAccessExpression(wrapper.expression) && ts.isArrayLiteralExpression(wrapper.expression.expression)) {
        for (const element of wrapper.expression.expression.elements) { const v = literalString(element); if (v !== undefined) info.values.add(v); }
        guard(); return;
      }
      info.kinds.add(callee === "String" ? "string" : callee === "Number" ? "number" : "boolean"); return;
    }
    // A local check such as uuidString(body.x) or cents(body.x): what it lets through is its return type.
    const declaration = declarationOf(checker, parent.expression);
    if (declaration !== undefined && (inWeb(declaration) || /api-security/u.test(declaration.getSourceFile().fileName))) {
      const signature = checker.getResolvedSignature(parent);
      const predicate = signature === undefined ? undefined : checker.getTypePredicateOfSignature(signature);
      let type = predicate?.type ?? checker.getTypeAtLocation(parent);
      // A plain yes/no check says nothing about the value's type.
      if (predicate === undefined && type.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral) || type.flags & ts.TypeFlags.Union && type.types.every((t) => t.flags & ts.TypeFlags.BooleanLiteral) && predicate === undefined) type = undefined;
      const kept = type === undefined ? [] : type.flags & ts.TypeFlags.Union ? type.types.filter((t) => !(t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void))) : [type];
      // A function that turns the value into an object or a promise is using it, not checking it.
      if (predicate === undefined && kept.some((t) => t.flags & ts.TypeFlags.Object && !checker.isArrayType(t) || t.symbol?.name === "Promise")) return;
      const accepts = checkerAcceptsUndefined(declaration);
      if (!accepts) guard();
      if (accepts) info.optional = true;
      for (const t of kept) {
        // null back from a check is "accepted as empty" only when the check also accepts a missing value (note());
        // otherwise (uuidString) it means the value was refused.
        if (t.flags & ts.TypeFlags.Null) { if (predicate !== undefined || accepts || acceptsNull(declaration)) info.values.add(null); continue; }
        if (t.flags & ts.TypeFlags.StringLiteral) { info.values.add(t.value); continue; }
        if (t.flags & (ts.TypeFlags.String | ts.TypeFlags.TemplateLiteral)) info.kinds.add("string");
        else if (t.flags & (ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral)) info.kinds.add(/cents|amount|int|count|version|minutes|seconds|part|limit/iu.test(callee) ? "integer" : "number");
        else if (t.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) info.kinds.add("boolean");
        else if (checker.isArrayType(t)) info.kinds.add("array");
        else if (t.flags & ts.TypeFlags.Object) info.kinds.add("object");
      }
      if (/uuid|(^|\.)uid$|Id$/u.test(callee)) info.formats.add("uuid");
      if (/(^|\.)day$|date/iu.test(callee)) info.formats.add("date");
    }
  }
}
/** `value === null ? null`: an explicit null is accepted and passed on. */
function acceptsNull(declaration) {
  const fn = functionOf(declaration);
  if (fn === undefined || !ts.isFunctionLike(fn) || (fn.parameters?.length ?? 0) === 0) return false;
  const name = fn.parameters[0].name.getText().replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`${name}\\s*===\\s*null\\s*\\?\\s*null`, "u").test((fn.body ?? fn).getText());
}
const refuses = (statement) => {
  const first = statement !== undefined && ts.isBlock(statement) ? statement.statements[0] : statement;
  if (first === undefined) return false;
  if (ts.isThrowStatement(first)) return true;
  if (!ts.isReturnStatement(first)) return false;
  const value = first.expression;
  if (value === undefined || value.kind === ts.SyntaxKind.NullKeyword || value.kind === ts.SyntaxKind.FalseKeyword || ts.isIdentifier(value) && value.text === "undefined") return true;
  return /invalid|error|refus|fail|bad|reject/iu.test(value.getText().slice(0, 60)) || /\b4\d\d\b/u.test(value.getText().slice(0, 120));
};
/**
 * True when the check on a field feeds a guard that refuses the request: the check is in the condition of an
 * `if (…) return invalid()` at the top of its function, or in a top-level variable that such a guard tests.
 */
function guarded(access) {
  let statement = access, fn;
  while (statement.parent !== undefined) {
    if (ts.isFunctionLike(statement.parent)) { fn = statement.parent; break; }
    if (ts.isBlock(statement.parent) && ts.isFunctionLike(statement.parent.parent)) { fn = statement.parent.parent; break; }
    statement = statement.parent;
  }
  if (fn === undefined || fn.body === undefined || !ts.isBlock(fn.body)) return fn !== undefined && fn.body !== undefined && !ts.isBlock(fn.body);
  const top = fn.body.statements;
  if (ts.isIfStatement(statement) && isInside(access, statement.expression)) return refuses(statement.thenStatement);
  if (ts.isReturnStatement(statement)) return statement.expression !== undefined && isInside(access, statement.expression);
  if (ts.isVariableStatement(statement)) {
    const names = statement.declarationList.declarations.filter((d) => d.initializer !== undefined && isInside(access, d.initializer)).flatMap((d) => ts.isIdentifier(d.name) ? [d.name.text] : []);
    const index = top.indexOf(statement);
    return top.slice(index + 1).some((later) => ts.isIfStatement(later) && refuses(later.thenStatement) && names.some((name) => new RegExp(`\\b${name}\\b`, "u").test(later.expression.getText())));
  }
  return false;
}
const isInside = (node, container) => node.pos >= container.pos && node.end <= container.end;
/** A field read only inside one branch (a switch case, an if/else body, a ?: arm) is not needed by every request. */
function branchOnly(node) {
  for (let child = node, parent = node.parent; parent !== undefined && !ts.isFunctionLike(parent); child = parent, parent = parent.parent) {
    if (ts.isCaseClause(parent) || ts.isDefaultClause(parent)) return true;
    if (ts.isIfStatement(parent) && child !== parent.expression) return true;
    if (ts.isConditionalExpression(parent) && child !== parent.condition) return true;
    if (ts.isBinaryExpression(parent) && [ts.SyntaxKind.AmpersandAmpersandToken].includes(parent.operatorToken.kind) && child === parent.right && !/undefined|null/u.test(parent.left.getText())) return true;
  }
  return false;
}
/** A check that turns a missing value into something accepted (for example `value === undefined ? null`) makes the field optional. */
function checkerAcceptsUndefined(declaration) {
  const fn = functionOf(declaration);
  if (fn === undefined || !ts.isFunctionLike(fn) || (fn.parameters?.length ?? 0) === 0) return false;
  if (fn.parameters[0].initializer !== undefined || fn.parameters[0].questionToken !== undefined) return true;
  const text = (fn.body ?? fn).getText(), name = fn.parameters[0].name.getText().replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const missing = new RegExp(`${name}\\s*===\\s*undefined\\s*(\\|\\||\\?)`, "u"), refusesMissing = new RegExp(`${name}\\s*===\\s*undefined\\s*\\?\\s*undefined`, "u");
  return missing.test(text) && !refusesMissing.test(text);
}
function fieldSchema(info) {
  const values = [...info.values];
  const strings = values.filter((v) => typeof v === "string"), nullable = values.includes(null);
  const kinds = [...info.kinds].filter((k) => ["string", "number", "integer", "boolean", "array", "object"].includes(k));
  let schema;
  if (strings.length > 0 && kinds.every((k) => k === "string")) schema = { type: "string", enum: strings.sort() };
  else if (kinds.length === 1) schema = { type: kinds[0] };
  else if (kinds.length === 2 && kinds.includes("integer") && kinds.includes("number")) schema = { type: "number" };
  else if (kinds.length > 1) schema = { type: [...new Set(kinds)].sort() };
  else schema = {};
  if (schema.type === "string" && schema.enum === undefined && info.formats.has("uuid")) schema.format = "uuid";
  if (schema.type === "string" && schema.enum === undefined && info.formats.has("date") && !info.formats.has("uuid")) schema.format = "date";
  if (nullable && schema.type !== undefined) { schema.type = [...new Set([...(Array.isArray(schema.type) ? schema.type : [schema.type]), "null"])]; if (schema.enum) schema.enum.push(null); }
  return schema;
}

// ---------- reviewed request rules (post-#240 audit CP14) ----------

/** Required-nullable fields, patterns and bounds the code probe cannot read, from docs/m0/contracts/request-rules.json. */
export const requestRules = JSON.parse(readFileSync(resolve(repoRoot, "docs/m0/contracts/request-rules.json"), "utf8"));
export function applyRequestRules(name, schema) {
  const rule = name.startsWith("$") ? undefined : requestRules[name];
  if (rule === undefined) return schema;
  const properties = { ...(schema.properties ?? {}) };
  for (const [key, fragment] of Object.entries(rule.properties ?? {})) {
    if (properties[key] === undefined) throw new Error(`${name}: request rule for ${key}, which the route does not read`);
    properties[key] = { ...properties[key], ...fragment };
  }
  const required = rule.required === undefined ? schema.required : [...rule.required].sort();
  for (const key of required ?? []) if (properties[key] === undefined) throw new Error(`${name}: required ${key} is not a field`);
  return { ...schema, properties, ...(required === undefined ? {} : { required }) };
}

// ---------- writing the OpenAPI operation ----------

const STATUS_TEXT = { 200: "Authorized result", 201: "Created", 202: "Accepted", 204: "Done, no content", 206: "Part of the file", 304: "Not modified: the copy the device kept is still current", 301: "Moved", 302: "Redirect", 303: "Redirect", 307: "Redirect", 308: "Redirect", 400: "Malformed request", 401: "Unauthenticated/revoked", 403: "Action denied", 404: "Unknown or inaccessible object", 405: "Method not allowed", 409: "Conflict with the current version", 410: "No longer available", 413: "Too large", 415: "Unsupported file type", 416: "Range not satisfiable", 422: "Business rule refused the request", 423: "Locked", 425: "Not ready yet; try again shortly", 428: "Precondition required", 429: "Rate limited or busy", 500: "Server error", 502: "Upstream unavailable", 503: "Temporarily unavailable", 504: "Upstream timed out" };

export function buildOperation(entry, derived) {
  const { operation } = entry;
  const out = {};
  for (const key of ["operationId", "summary", "tags"]) if (operation[key] !== undefined) out[key] = operation[key];
  const doc = (operation.description ?? "").replace(/\n\nServed by `[^`]+`\.[^]*$/u, "")
    .replace(/(\n\n|^)(?:(?:Needs a signed-in session\.|The request must come from the app's own origin\.|Counts toward the business change rate limit\.) ?)+$/u, "")
    .replace(/^[A-Z]+ \/[^\n]*$/u, "").trim();
  const authority = [...derived.authority].sort();
  const notes = [];
  if (authority.includes("session")) notes.push("Needs a signed-in session.");
  if (authority.includes("same-origin")) notes.push("The request must come from the app's own origin.");
  if (authority.includes("rate-limit")) notes.push("Counts toward the business change rate limit.");
  out.description = [doc === "" ? `${entry.method.toUpperCase()} ${entry.path}` : doc, notes.join(" "), `Served by \`${entry.file}\`. Request and reply shapes are read from that code by scripts/api-contract-from-code.mjs.`].filter(Boolean).join("\n\n");
  out["x-bm-contract-level"] = LEVEL;
  out["x-bm-source"] = entry.file;
  if (operation["x-bm-adopted-from-design"] === true) out["x-bm-adopted-from-design"] = true;
  // Explicit reviewed parameter constraints, like request-rules.json for body
  // fields, preserve route-specific limits that the probe cannot infer.
  const parameterRules = operation["x-bm-parameter-rules"];
  if (parameterRules !== undefined) out["x-bm-parameter-rules"] = parameterRules;
  out["x-bm-authority"] = authority;
  if (!authority.includes("session")) out.security = [{ Session: [] }, {}];

  const parameters = (operation.parameters ?? []).filter((p) => p.in === "path");
  for (const [name, kind] of [...derived.query].sort(([a], [b]) => a.localeCompare(b))) {
    parameters.push({ name, in: "query", required: false, schema: kind === "array" ? { type: "array", items: { type: "string" } } : { type: "string" } });
  }
  const IGNORED = new Set(["origin", "referer", "cookie", "host", "user-agent", "content-type", "content-length", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "x-forwarded-for", "x-real-ip", "x-forwarded-proto", "x-forwarded-host", "accept", "accept-language", "idempotency-key"]);
  for (const name of [...derived.headers].sort()) {
    if (name === "Idempotency-Key") parameters.push({ name, in: "header", required: true, schema: { type: "string", minLength: 1, maxLength: 128 }, description: "Unique per signed-in person and change; a repeat with the same key and body gets the first answer." });
    else if (!IGNORED.has(name)) parameters.push({ name, in: "header", required: false, schema: { type: "string" } });
  }
  if (parameterRules !== undefined) for (const [key, rule] of Object.entries(parameterRules)) {
    const parameter = parameters.find(p => `${p.in}:${p.name}` === key);
    if (parameter === undefined) throw new Error(`${entry.method.toUpperCase()} ${entry.path}: rule for unknown parameter ${key}`);
    Object.assign(parameter, rule);
  }
  if (parameters.length > 0) out.parameters = parameters;

  const { bodies } = derived;
  const writes = ["post", "put", "patch", "delete"].includes(entry.method);
  // Post-#252 audit CP13 (found by the request check): a handler shared by GET and POST reads the body only for POST;
  // a GET or HEAD never has one.
  if (!writes) { /* no request body */ }
  else if (bodies.json || bodies.fields.size > 0) {
    const schema = applyRequestRules(`${entry.method.toUpperCase()} ${entry.path}`, bodyObject(bodies, []));
    out.requestBody = { required: true, content: { "application/json": { schema } } };
  } else if (bodies.form) {
    const properties = Object.fromEntries([...bodies.formFields].sort().map((name) => [name, {}]));
    out.requestBody = { required: true, content: { "multipart/form-data": { schema: { type: "object", properties } } } };
  } else if (bodies.bytes) out.requestBody = { required: true, content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } };

  const responses = {};
  for (const [status, schemas] of [...derived.replies.success].sort(([a], [b]) => a - b)) {
    const unique = schemas.filter((s, i) => schemas.findIndex((x) => JSON.stringify(x) === JSON.stringify(s)) === i);
    const schema = unique.some((s) => Object.keys(s).length === 0) ? {} : unique.length === 1 ? unique[0] : { anyOf: unique };
    responses[status] = { description: STATUS_TEXT[status] ?? "Reply", content: { "application/json": { schema } } };
  }
  for (const reply of derived.raw) {
    if (reply.empty) { if (reply.status < 400 && responses[reply.status] === undefined) responses[reply.status] = { description: STATUS_TEXT[reply.status] ?? "Reply" }; continue; }
    const target = responses[reply.status] ?? (responses[reply.status] = { description: STATUS_TEXT[reply.status] ?? "File", content: {} });
    target.content ??= {};
    target.content[reply.contentType] = { schema: { type: "string", format: "binary" } };
  }
  for (const status of [...new Set(derived.redirects)].sort()) responses[status] ??= { description: STATUS_TEXT[status] ?? "Redirect", headers: { Location: { schema: { type: "string" } } } };
  const errorStatuses = [...derived.replies.errorStatuses].filter((s) => s >= 400 && s < 600).sort((a, b) => a - b);
  for (const status of errorStatuses) if (responses[status] === undefined) responses[status] = { description: STATUS_TEXT[status] ?? "Refused", content: { "application/json": { schema: derived.replies.errorSchema(status) ?? { type: "object" } } } };
  if (Object.keys(responses).every((s) => Number(s) >= 400)) responses.default = { description: "Reply not described by the code's types", content: { "application/json": { schema: {} } } };
  out.responses = responses;
  return out;
}

/** The JSON body object at a path ([] is the body itself), with its nested objects. */
function bodyObject(bodies, prefix) {
  const at = prefix.join("."), depth = prefix.length;
  const paths = [...bodies.fields.keys()].map((key) => key.split(".")).filter((parts) => parts.length > depth && parts.slice(0, depth).join(".") === at);
  const keys = [...new Set([...paths.map((parts) => parts[depth]), ...(bodies.closed.get(at) ?? [])])].sort();
  const properties = {}, required = [];
  for (const key of keys) {
    const path = [...prefix, key], name = path.join(".");
    const info = bodies.fields.get(name);
    const hasChildren = [...bodies.fields.keys()].some((k) => k.startsWith(`${name}.`)) || bodies.closed.has(name);
    properties[key] = hasChildren ? bodyObject(bodies, path) : info === undefined ? {} : fieldSchema(info);
    if (bodies.exact.get(at)?.has(key) || info !== undefined && !info.optional && info.guarded) required.push(key);
    else if (hasChildren && info !== undefined && !info.optional && info.guarded) required.push(key);
  }
  const schema = { type: "object", properties };
  if (required.length > 0) schema.required = required;
  if (bodies.closed.has(at)) schema.additionalProperties = false;
  return schema;
}

export function regenerate(document) {
  const { results, schemas } = deriveContract(document);
  const next = structuredClone(document);
  for (const name of Object.keys(next.components.schemas)) if (name.startsWith(PREFIX)) Reflect.deleteProperty(next.components.schemas, name);
  for (const [name, schema] of Object.entries(schemas).sort(([a], [b]) => a.localeCompare(b))) next.components.schemas[name] = schema;
  for (const entry of results) next.paths[entry.path][entry.method] = buildOperation(entry, entry.derived);
  return next;
}

export const serialize = (document) => `${JSON.stringify(document, null, 2)}\n`;

/**
 * Hand-written design entries that the recorded browser traffic showed no longer match the app (plan W12 step 6)
 * are adopted: from then on they are read from the code like the others. `--adopt "GET /me/schedule"`.
 */
export async function adopt(document, operations) {
  const { routeInventory } = await import("./api-route-inventory.mjs");
  const routes = await routeInventory();
  for (const name of operations) {
    const [method, path] = name.split(" ");
    const operation = document.paths[path]?.[method.toLowerCase()];
    const route = routes.find((r) => r.path === path);
    if (operation === undefined || route === undefined) throw new Error(`${name}: not in openapi.json or not served`);
    operation["x-bm-contract-level"] = LEVEL;
    operation["x-bm-source"] = route.file;
    operation["x-bm-adopted-from-design"] = true;
  }
  return document;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const current = readFileSync(canonicalPath, "utf8");
  const adopting = process.argv.flatMap((arg, i) => process.argv[i - 1] === "--adopt" ? [arg] : []);
  const next = serialize(regenerate(adopting.length > 0 ? await adopt(JSON.parse(current), adopting) : JSON.parse(current)));
  if (process.argv.includes("--write")) {
    writeFileSync(canonicalPath, next); writeFileSync(generatedPath, next);
    console.log("openapi.json regenerated from the route code.");
  } else if (process.argv.includes("--check")) {
    if (next !== current) { console.error("openapi.json does not match the route code. Run: node scripts/api-contract-from-code.mjs --write"); process.exit(1); }
    console.log("Code-level contract entries match the route code.");
  } else process.stdout.write(next);
}
