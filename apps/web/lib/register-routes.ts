import { randomUUID } from "node:crypto";
import {
  createRegisterConnection, databaseErrorCode, databaseErrorConstraint, newRegisterPairingCode, pairRegisterDevice, readRegisterDay, readRegisterPage, readRegisterSecretsEnc,
  receiveRegisterDocuments, registerDeviceContext, registerHeartbeat, removeRegisterDevice, saveRegisterConnection, type RegisterPage, type RegisterState
} from "@bm/database";
import { authenticatedContext, policyPool } from "./server-context";
import { requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { posJsonRequest, readPosJson } from "./pos-api";
import { checkSettings, collectorOf, REGISTER_SYSTEMS, systemById } from "./register-catalog";
import {
  bearerToken, connectorRateLimit, installCommands, MAX_BATCH_BYTES, networkKey, newDeviceToken, newPairingCode, normalizePairingCode, openRegisterSecrets,
  parseDocumentBatch, readDocuments, registerSecret, sealRegisterSecrets, sha256Hex
} from "./register";
import { appOrigin } from "./quickbooks";
import { pairTankGaugeComputer } from "./tank-gauge-routes";

/** Live register connection routes (owner, 6 Dec 2026; migration 243). */

const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
const MESSAGES: Record<string, string> = {
  NOT_FOUND: "The register connection is not available for you here.",
  FORBIDDEN: "This request was refused.",
  UNAUTHENTICATED: "Sign in again to continue.",
  INVALID_REQUEST: "The request could not be read.",
  INVALID_FIELDS: "Check the highlighted fields.",
  STATE_CONFLICT: "Someone else changed this connection. Reload to see the latest.",
  LIMIT: "A location has at most three register connections. Turn one off first.",
  RATE_LIMITED: "Too many requests. Wait a minute and try again.",
  UNAVAILABLE: "The register connection is unavailable. Please retry."
};
function error(code: keyof typeof MESSAGES, status: number, fields?: readonly string[]) {
  return json({ code, request_id: randomUUID(), message: MESSAGES[code], ...(fields ? { fields: Object.fromEntries(fields.map((f) => [f, "Check this field."])) } : {}) }, status);
}
function failure(e: unknown): Response {
  const code = databaseErrorCode(e), constraint = databaseErrorConstraint(e);
  if (constraint === "register_limit") return error("LIMIT", 409);
  return ["BM404", "42501", "23503"].includes(code) ? error("NOT_FOUND", 404)
    : ["BM409", "23505", "40001", "40P01"].includes(code) ? error("STATE_CONFLICT", 409)
    : ["BM422", "22P02", "23514", "22007", "22008"].includes(code) ? error("INVALID_FIELDS", 422) : error("UNAVAILABLE", 503);
}

type Ctx = { sessionId: string; userId: string; tenantId: string };
async function owner(request: Request, locationId: string, operation: "read" | "write"): Promise<Ctx | Response> {
  if (uuidString(locationId) === null) return error("NOT_FOUND", 404);
  if (!(request.method === "GET" ? requireSameOriginRead(request) : requireSameOrigin(request))) return error("FORBIDDEN", 403);
  const c = await authenticatedContext().catch(() => undefined);
  if (c === undefined) return error("UNAVAILABLE", 503);
  if (c === null) return error("UNAUTHENTICATED", 401);
  if (c.policy.supportGrantId || !c.policy.tenantId) return error("NOT_FOUND", 404);
  const limited = operation === "read"
    ? consumeBusinessReadRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, sessionId: c.session.session.id, supportGrantId: null, locationId, operation: "operations.pos.read" })
    : consumeBusinessMutationRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, operation: "operations.pos.mutate" });
  if (!limited.allowed) return error("RATE_LIMITED", 429);
  return { sessionId: c.session.session.id, userId: c.session.user.id, tenantId: c.policy.tenantId };
}
async function body(request: Request, keys: readonly string[]): Promise<Record<string, unknown> | null> {
  if (!posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null) as Record<string, unknown> | null;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return Object.keys(value).every((k) => keys.includes(k)) ? value : null;
}

/** What the page needs about each system (no secrets ever leave the server). */
const catalog = () => REGISTER_SYSTEMS;
const withCatalog = (page: RegisterPage) => ({ ...page, catalog: catalog() });

/** GET: the location's connections and the catalog. POST: a new connection. */
export async function registerConnectionsRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  const c = await owner(request, locationId, request.method === "GET" ? "read" : "write");
  if (c instanceof Response) return c;
  try {
    if (request.method === "GET") {
      if (new URL(request.url).searchParams.size) return error("INVALID_REQUEST", 400);
      return json(withCatalog(await readRegisterPage(policyPool(), c.sessionId, locationId)));
    }
    const b = await body(request, ["system", "collector", "label", "values"]);
    if (b === null || typeof b.system !== "string" || typeof b.collector !== "string" || typeof b.label !== "string" ||
        b.values === null || typeof b.values !== "object" || Array.isArray(b.values)) return error("INVALID_REQUEST", 400);
    const system = systemById(b.system), collector = system === undefined ? undefined : collectorOf(system, b.collector);
    if (system === undefined || collector === undefined) return error("INVALID_FIELDS", 422, ["system"]);
    const label = b.label.trim();
    const checked = checkSettings(collector, b.values as Record<string, unknown>);
    const bad = [...(label.length < 1 || label.length > 60 ? ["label"] : []), ...(checked.ok ? [] : checked.fields)];
    if (!checked.ok || bad.length > 0) return error("INVALID_FIELDS", 422, bad);
    const sealed = Object.keys(checked.secrets).length > 0 ? sealRegisterSecrets(registerSecret(), checked.secrets) : null;
    return json(withCatalog(await createRegisterConnection(policyPool(), { sessionId: c.sessionId, locationId, system: system.id, collector: collector.id,
      label, settings: checked.settings, secretsEnc: sealed, secretNames: checked.secretNames })), 201);
  } catch (e) { return failure(e); }
}

/** PUT: change the details, pause, resume or turn off. Passwords left empty stay as saved. */
export async function registerConnectionRoute(request: Request, context: { params: Promise<{ locationId: string; connectionId: string }> }) {
  const { locationId, connectionId } = await context.params;
  const c = await owner(request, locationId, "write");
  if (c instanceof Response) return c;
  if (uuidString(connectionId) === null) return error("NOT_FOUND", 404);
  try {
    const b = await body(request, ["expected_version", "label", "collector", "values", "state"]);
    if (b === null || !Number.isSafeInteger(b.expected_version) || typeof b.label !== "string" || typeof b.collector !== "string" ||
        !["on", "paused", "off"].includes(String(b.state)) || b.values === null || typeof b.values !== "object" || Array.isArray(b.values)) return error("INVALID_REQUEST", 400);
    const page = await readRegisterPage(policyPool(), c.sessionId, locationId);
    const current = page.connections.find((x) => x.id === connectionId);
    if (current === undefined) return error("NOT_FOUND", 404);
    const system = systemById(current.system), collector = system === undefined ? undefined : collectorOf(system, b.collector);
    if (system === undefined || collector === undefined) return error("INVALID_FIELDS", 422, ["collector"]);
    const label = b.label.trim();
    // Passwords carry over only within the same way of collecting.
    const checked = checkSettings(collector, b.values as Record<string, unknown>, collector.id === current.collector ? current.secret_names : []);
    const bad = [...(label.length < 1 || label.length > 60 ? ["label"] : []), ...(checked.ok ? [] : checked.fields)];
    if (!checked.ok || bad.length > 0) return error("INVALID_FIELDS", 422, bad);
    let sealed: string | null = null;
    if (Object.keys(checked.secrets).length > 0) {
      // Merge new passwords with the kept ones so one sealed value always holds them all.
      const kept = checked.secretNames.filter((n) => !(n in checked.secrets));
      sealed = sealRegisterSecrets(registerSecret(), { ...(kept.length > 0 ? await keptSecrets(c, locationId, connectionId, kept) : {}), ...checked.secrets });
    }
    return json(withCatalog(await saveRegisterConnection(policyPool(), { sessionId: c.sessionId, locationId, connectionId, expectedVersion: Number(b.expected_version),
      label, collector: collector.id, settings: checked.settings, secretsEnc: sealed, secretNames: checked.secretNames, state: b.state as RegisterState })));
  } catch (e) { return failure(e); }
}
/** The saved passwords of a connection the owner may manage (decrypted on the server only). */
async function keptSecrets(c: Ctx, locationId: string, connectionId: string, names: readonly string[]): Promise<Record<string, string>> {
  const sealed = await readRegisterSecretsEnc(policyPool(), c.sessionId, locationId, connectionId);
  const all = sealed === null ? {} : openRegisterSecrets(registerSecret(), sealed);
  return Object.fromEntries(names.filter((n) => typeof all[n] === "string").map((n) => [n, all[n] as string]));
}

/** POST: a one-time pairing code for the store computer, shown once. */
export async function registerPairingCodeRoute(request: Request, context: { params: Promise<{ locationId: string; connectionId: string }> }) {
  const { locationId, connectionId } = await context.params;
  const c = await owner(request, locationId, "write");
  if (c instanceof Response) return c;
  if (uuidString(connectionId) === null) return error("NOT_FOUND", 404);
  try {
    const b = await body(request, []);
    if (b === null) return error("INVALID_REQUEST", 400);
    const code = newPairingCode();
    const saved = await newRegisterPairingCode(policyPool(), c.sessionId, locationId, connectionId, sha256Hex(code));
    return json({ code, expires_at: saved.expires_at, install: installCommands(appOrigin(), code) }, 201);
  } catch (e) { return failure(e); }
}

/** POST: remove a store computer. It stops at its next call. */
export async function registerRemoveDeviceRoute(request: Request, context: { params: Promise<{ locationId: string; connectionId: string; deviceId: string }> }) {
  const { locationId, connectionId, deviceId } = await context.params;
  const c = await owner(request, locationId, "write");
  if (c instanceof Response) return c;
  if (uuidString(connectionId) === null || uuidString(deviceId) === null) return error("NOT_FOUND", 404);
  try {
    const b = await body(request, []);
    if (b === null) return error("INVALID_REQUEST", 400);
    return json(withCatalog(await removeRegisterDevice(policyPool(), c.sessionId, locationId, connectionId, deviceId)));
  } catch (e) { return failure(e); }
}

/** GET [?date=YYYY-MM-DD]: the day's sales from the register (without a date: the location's business day today). */
export async function registerSalesRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  const c = await owner(request, locationId, "read");
  if (c instanceof Response) return c;
  const params = new URL(request.url).searchParams;
  const date = params.get("date");
  if (params.size > 1 || (params.size === 1 && (date === null || !/^\d{4}-\d{2}-\d{2}$/u.test(date)))) return error("INVALID_REQUEST", 400);
  try { return json(await readRegisterDay(policyPool(), c.sessionId, locationId, date)); } catch (e) { return failure(e); }
}

// --- The store computer -----------------------------------------------------------------------------------------

const deviceError = (code: string, status: number, message: string) => json({ code, message }, status);
const deviceRefused = () => deviceError("DEVICE_NOT_RECOGNIZED", 401, "This computer is not connected. Pair it again with a new code.");
function deviceFailure(e: unknown): Response {
  const constraint = databaseErrorConstraint(e);
  if (constraint === "register_device") return deviceRefused();
  const code = databaseErrorCode(e);
  return ["BM422", "22P02", "23514", "22007", "22008"].includes(code)
    ? deviceError("INVALID_REQUEST", 422, "The data could not be saved.") : deviceError("UNAVAILABLE", 503, "Try again shortly.");
}
async function deviceJson(request: Request, maxBytes: number): Promise<unknown> {
  if (!posJsonRequest(request)) return null;
  return readPosJson(request, maxBytes).catch(() => null);
}
const text = (v: unknown, max: number, pattern?: RegExp): string | null =>
  typeof v === "string" && v.trim().length >= 1 && v.length <= max && !/[\u0000-\u001f\u007f]/u.test(v) && (pattern === undefined || pattern.test(v)) ? v.trim() : null;

/** POST {code, device_name, agent_version, platform}: exchange a pairing code for this computer's key (shown once). */
export async function connectorPairRoute(request: Request) {
  if (!connectorRateLimit(["pair", networkKey(request)], 10)) return deviceError("RATE_LIMITED", 429, "Too many tries. Wait a minute.");
  const b = await deviceJson(request, 4096) as Record<string, unknown> | null;
  if (b === null || typeof b !== "object" || Object.keys(b).sort().join(",") !== "agent_version,code,device_name,platform") return deviceError("INVALID_REQUEST", 400, "The request could not be read.");
  const code = normalizePairingCode(b.code), name = text(b.device_name, 80), version = text(b.agent_version, 30, /^[0-9A-Za-z.+-]+$/u), os = text(b.platform, 60);
  if (code === null || name === null || version === null || os === null) return deviceError("INVALID_REQUEST", 400, "The request could not be read.");
  const token = newDeviceToken();
  const input = { codeHash: sha256Hex(code), tokenHash: sha256Hex(token), name, agentVersion: version, platform: os };
  const refused = () => deviceError("CODE_NOT_ACCEPTED", 404, "That code is not valid. It may have expired or been used. Ask for a new one in Settings (Register connection or Tank gauge).");
  try {
    const paired = await pairRegisterDevice(policyPool(), input);
    return json({ token, kind: "register", ...paired }, 201);
  } catch (e) {
    if (databaseErrorConstraint(e) !== "register_pairing") return deviceFailure(e);
  }
  // Owner, 12 Dec 2026: the same program also reads tank gauges; their codes are kept apart (migration 265).
  try {
    const paired = await pairTankGaugeComputer(input);
    return json({ token, kind: "tank_gauge", device_id: paired.device_id, connection_id: paired.connection_id, system: paired.gauge, location_name: paired.location_name }, 201);
  } catch (e) {
    return databaseErrorConstraint(e) === "tank_gauge_pairing" ? refused() : deviceFailure(e);
  }
}

async function device(request: Request, limit: number): Promise<string | Response> {
  const token = bearerToken(request);
  if (token === null) return deviceRefused();
  const hash = sha256Hex(token);
  if (!connectorRateLimit(["device", hash], limit)) return deviceError("RATE_LIMITED", 429, "Too many requests. Slow down.");
  return hash;
}

/** GET: what this computer should collect, with the passwords it needs. */
export async function connectorConfigRoute(request: Request) {
  const hash = await device(request, 30);
  if (hash instanceof Response) return hash;
  try {
    const ctx = await registerDeviceContext(policyPool(), hash);
    const system = systemById(ctx.system);
    const secrets = ctx.secrets_enc === null ? {} : openRegisterSecrets(registerSecret(), ctx.secrets_enc);
    return json({ device_id: ctx.device_id, connection_id: ctx.connection_id, location_name: ctx.location_name, system: ctx.system,
      supported: system?.status === "ready", collector: ctx.collector, state: ctx.state, settings: { ...ctx.settings, ...secrets } });
  } catch (e) { return deviceFailure(e); }
}

/** POST {agent_version, status, problem}: "I'm alive", with the last problem (or null when everything works). */
export async function connectorHeartbeatRoute(request: Request) {
  const hash = await device(request, 30);
  if (hash instanceof Response) return hash;
  const b = await deviceJson(request, 4096) as Record<string, unknown> | null;
  if (b === null || typeof b !== "object" || Object.keys(b).sort().join(",") !== "agent_version,problem,status") return deviceError("INVALID_REQUEST", 400, "The request could not be read.");
  const version = text(b.agent_version, 30, /^[0-9A-Za-z.+-]+$/u);
  const problem = b.problem === null ? null : text(b.problem, 300);
  const status = b.status;
  if (version === null || (b.problem !== null && problem === null) || status === null || typeof status !== "object" || Array.isArray(status) ||
      JSON.stringify(status).length > 2000) return deviceError("INVALID_REQUEST", 400, "The request could not be read.");
  try { return json(await registerHeartbeat(policyPool(), { tokenHash: hash, agentVersion: version, status: status as Record<string, unknown>, problem })); }
  catch (e) { return deviceFailure(e); }
}

/** POST {documents: [{key, content}]}: new files from the register. Answers which were taken. */
export async function connectorDocumentsRoute(request: Request) {
  const hash = await device(request, 120);
  if (hash instanceof Response) return hash;
  const docs = parseDocumentBatch(await deviceJson(request, MAX_BATCH_BYTES));
  if (docs === null) return deviceError("INVALID_REQUEST", 400, "The files could not be read.");
  try {
    const ctx = await registerDeviceContext(policyPool(), hash);
    const system = systemById(ctx.system);
    if (system === undefined || system.status !== "ready") return deviceError("NOT_SUPPORTED", 409, "This register type cannot send sales yet.");
    if (ctx.state !== "on") return json({ state: ctx.state, accepted: [], added: 0, duplicates: 0 });
    return json(await receiveRegisterDocuments(policyPool(), hash, readDocuments(system.format, docs)));
  } catch (e) { return deviceFailure(e); }
}
