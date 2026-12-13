import { randomUUID } from "node:crypto";
import {
  createTankGaugeConnection, databaseErrorCode, databaseErrorConstraint, newTankGaugePairingCode, pairTankGaugeDevice, readTankGaugeLive, readTankGaugePage,
  readTankCompliance, readTankGaugeSecretsEnc, receiveTankGaugeReading, removeTankGaugeDevice, requestTankGaugeRead, saveTankGaugeConnection, saveTankGaugeTanks, setTankGaugeFill,
  tankGaugeDeviceContext, tankGaugeHeartbeat, type TankGaugeMethod, type TankGaugePage, type TankGaugeState, type TankProduct
} from "@bm/database";
import { authenticatedContext, policyPool } from "./server-context";
import { requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { posJsonRequest, readPosJson } from "./pos-api";
import { checkTankGaugeSettings, gaugeById, methodOf, modelOf, TANK_GAUGES } from "./tank-gauge-catalog";
import { bearerToken, connectorRateLimit, installCommands, newPairingCode, openRegisterSecrets, registerSecret, sealRegisterSecrets, sha256Hex } from "./register";
import { MAX_READING_BYTES, parseReadingBody, tunnelServer, TUNNEL_NETWORK, TUNNEL_SERVER_ADDRESS } from "./tank-gauge";
import { appOrigin } from "./quickbooks";

/** Tank gauge connection routes (owner, 12 Dec 2026; migration 265). */

const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
const MESSAGES: Record<string, string> = {
  NOT_FOUND: "The tank gauge connection is not available for you here.",
  FORBIDDEN: "This request was refused.",
  UNAUTHENTICATED: "Sign in again to continue.",
  INVALID_REQUEST: "The request could not be read.",
  INVALID_FIELDS: "Check the highlighted fields.",
  STATE_CONFLICT: "Someone else changed this connection. Reload to see the latest.",
  LIMIT: "This location already has a tank gauge connection. Turn it off first.",
  NOT_ON: "Turn the connection on first.",
  RATE_LIMITED: "Too many requests. Wait a minute and try again.",
  UNAVAILABLE: "The tank gauge connection is unavailable. Please retry."
};
function error(code: keyof typeof MESSAGES, status: number, fields?: readonly string[]) {
  return json({ code, request_id: randomUUID(), message: MESSAGES[code], ...(fields ? { fields: Object.fromEntries(fields.map((f) => [f, "Check this field."])) } : {}) }, status);
}
function failure(e: unknown): Response {
  const code = databaseErrorCode(e), constraint = databaseErrorConstraint(e);
  if (constraint === "tank_gauge_limit") return error("LIMIT", 409);
  if (constraint === "tank_gauge_off") return error("NOT_ON", 409);
  return ["BM404", "42501", "23503"].includes(code) ? error("NOT_FOUND", 404)
    : ["BM409", "23505", "40001", "40P01"].includes(code) ? error("STATE_CONFLICT", 409)
    : ["BM422", "22P02", "23514", "22007", "22008"].includes(code) ? error("INVALID_FIELDS", 422) : error("UNAVAILABLE", 503);
}

type Ctx = { sessionId: string };
async function signedIn(request: Request, locationId: string, operation: "read" | "write"): Promise<Ctx | Response> {
  if (uuidString(locationId) === null) return error("NOT_FOUND", 404);
  if (!(request.method === "GET" ? requireSameOriginRead(request) : requireSameOrigin(request))) return error("FORBIDDEN", 403);
  const c = await authenticatedContext().catch(() => undefined);
  if (c === undefined) return error("UNAVAILABLE", 503);
  if (c === null) return error("UNAUTHENTICATED", 401);
  if (c.policy.supportGrantId || !c.policy.tenantId) return error("NOT_FOUND", 404);
  const limited = operation === "read"
    ? consumeBusinessReadRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, sessionId: c.session.session.id, supportGrantId: null, locationId, operation: "operations.fuel.read" })
    : consumeBusinessMutationRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, operation: "operations.fuel.configure" });
  if (!limited.allowed) return error("RATE_LIMITED", 429);
  return { sessionId: c.session.session.id };
}
async function body(request: Request, keys: readonly string[]): Promise<Record<string, unknown> | null> {
  if (!posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null) as Record<string, unknown> | null;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return Object.keys(value).every((k) => keys.includes(k)) ? value : null;
}
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** What the settings page needs besides the saved connections: the catalog, and the server side of the tunnel. */
const withCatalog = (page: TankGaugePage) => {
  const server = tunnelServer();
  return { ...page, catalog: TANK_GAUGES, tunnel: server === null ? null : { ...server, server_address: TUNNEL_SERVER_ADDRESS, network: TUNNEL_NETWORK } };
};

/** GET: the location's tank gauge connection and the catalog. POST: a new connection. */
export async function tankGaugeConnectionsRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  const c = await signedIn(request, locationId, request.method === "GET" ? "read" : "write");
  if (c instanceof Response) return c;
  try {
    if (request.method === "GET") {
      if (new URL(request.url).searchParams.size) return error("INVALID_REQUEST", 400);
      return json(withCatalog(await readTankGaugePage(policyPool(), c.sessionId, locationId)));
    }
    const b = await body(request, ["gauge", "model", "method", "label", "values"]);
    if (b === null || typeof b.gauge !== "string" || typeof b.model !== "string" || typeof b.method !== "string" || typeof b.label !== "string" || !isObject(b.values)) {
      return error("INVALID_REQUEST", 400);
    }
    const gauge = gaugeById(b.gauge), method = gauge === undefined ? undefined : methodOf(gauge, b.method), model = gauge === undefined ? undefined : modelOf(gauge, b.model);
    if (gauge === undefined || method === undefined || model === undefined) return error("INVALID_FIELDS", 422, ["gauge"]);
    const label = b.label.trim();
    const checked = checkTankGaugeSettings(method, b.values);
    const bad = [...(label.length < 1 || label.length > 60 ? ["label"] : []), ...(checked.ok ? [] : checked.fields)];
    if (!checked.ok || bad.length > 0) return error("INVALID_FIELDS", 422, bad);
    const sealed = Object.keys(checked.secrets).length > 0 ? sealRegisterSecrets(registerSecret(), checked.secrets) : null;
    return json(withCatalog(await createTankGaugeConnection(policyPool(), { sessionId: c.sessionId, locationId, gauge: gauge.id, model: model.id,
      method: method.id, label, settings: checked.settings, secretsEnc: sealed, secretNames: checked.secretNames })), 201);
  } catch (e) { return failure(e); }
}

/** PUT: change the details or the way of connecting, pause, resume or turn off. Passwords left empty stay as saved. */
export async function tankGaugeConnectionRoute(request: Request, context: { params: Promise<{ locationId: string; connectionId: string }> }) {
  const { locationId, connectionId } = await context.params;
  const c = await signedIn(request, locationId, "write");
  if (c instanceof Response) return c;
  if (uuidString(connectionId) === null) return error("NOT_FOUND", 404);
  try {
    const b = await body(request, ["expected_version", "model", "method", "label", "values", "state"]);
    if (b === null || !Number.isSafeInteger(b.expected_version) || typeof b.model !== "string" || typeof b.method !== "string" || typeof b.label !== "string" ||
        !["on", "paused", "off"].includes(String(b.state)) || !isObject(b.values)) return error("INVALID_REQUEST", 400);
    const page = await readTankGaugePage(policyPool(), c.sessionId, locationId);
    const current = page.connections.find((x) => x.id === connectionId);
    if (current === undefined) return error("NOT_FOUND", 404);
    const gauge = gaugeById(current.gauge), method = gauge === undefined ? undefined : methodOf(gauge, b.method), model = gauge === undefined ? undefined : modelOf(gauge, b.model);
    if (gauge === undefined || method === undefined || model === undefined) return error("INVALID_FIELDS", 422, ["method"]);
    const label = b.label.trim();
    // Passwords carry over only within the same way of connecting.
    const checked = checkTankGaugeSettings(method, b.values, method.id === current.method ? current.secret_names : []);
    const bad = [...(label.length < 1 || label.length > 60 ? ["label"] : []), ...(checked.ok ? [] : checked.fields)];
    if (!checked.ok || bad.length > 0) return error("INVALID_FIELDS", 422, bad);
    let sealed: string | null = null;
    if (Object.keys(checked.secrets).length > 0) {
      const kept = checked.secretNames.filter((n) => !(n in checked.secrets));
      sealed = sealRegisterSecrets(registerSecret(), { ...(kept.length > 0 ? await keptSecrets(c, locationId, connectionId, kept) : {}), ...checked.secrets });
    }
    return json(withCatalog(await saveTankGaugeConnection(policyPool(), { sessionId: c.sessionId, locationId, connectionId, expectedVersion: Number(b.expected_version),
      model: model.id, method: method.id as TankGaugeMethod, label, settings: checked.settings, secretsEnc: sealed, secretNames: checked.secretNames, state: b.state as TankGaugeState })));
  } catch (e) { return failure(e); }
}
async function keptSecrets(c: Ctx, locationId: string, connectionId: string, names: readonly string[]): Promise<Record<string, string>> {
  const sealed = await readTankGaugeSecretsEnc(policyPool(), c.sessionId, locationId, connectionId);
  const all = sealed === null ? {} : openRegisterSecrets(registerSecret(), sealed);
  return Object.fromEntries(names.filter((n) => typeof all[n] === "string").map((n) => [n, all[n] as string]));
}

const PRODUCTS: readonly (TankProduct | null)[] = ["regular", "mid", "premium", "diesel", null];
/** PUT {tanks: [{tank, product, label}]}: which grade each tank holds. */
export async function tankGaugeTanksRoute(request: Request, context: { params: Promise<{ locationId: string; connectionId: string }> }) {
  const { locationId, connectionId } = await context.params;
  const c = await signedIn(request, locationId, "write");
  if (c instanceof Response) return c;
  if (uuidString(connectionId) === null) return error("NOT_FOUND", 404);
  const b = await body(request, ["tanks"]);
  if (b === null || !Array.isArray(b.tanks) || b.tanks.length > 99) return error("INVALID_REQUEST", 400);
  const mapping: { tank: number; product: TankProduct | null; label: string | null }[] = [];
  for (const t of b.tanks) {
    if (!isObject(t) || Object.keys(t).some((k) => !["tank", "product", "label"].includes(k)) || !Number.isInteger(t.tank) || Number(t.tank) < 1 || Number(t.tank) > 99 ||
        !PRODUCTS.includes((t.product ?? null) as TankProduct | null) || !(t.label === null || t.label === undefined || (typeof t.label === "string" && t.label.length <= 40))) {
      return error("INVALID_FIELDS", 422, ["tanks"]);
    }
    const label = typeof t.label === "string" && t.label.trim() !== "" ? t.label.trim() : null;
    mapping.push({ tank: Number(t.tank), product: (t.product ?? null) as TankProduct | null, label });
  }
  try { return json(withCatalog(await saveTankGaugeTanks(policyPool(), c.sessionId, locationId, connectionId, mapping))); } catch (e) { return failure(e); }
}

/** PUT {enabled}: fill the fuel table from the gauge and the register after each business day closes (migration 266). */
export async function tankGaugeFillRoute(request: Request, context: { params: Promise<{ locationId: string; connectionId: string }> }) {
  const { locationId, connectionId } = await context.params;
  const c = await signedIn(request, locationId, "write");
  if (c instanceof Response) return c;
  if (uuidString(connectionId) === null) return error("NOT_FOUND", 404);
  const b = await body(request, ["enabled"]);
  if (b === null || typeof b.enabled !== "boolean") return error("INVALID_REQUEST", 400);
  try { return json(withCatalog(await setTankGaugeFill(policyPool(), c.sessionId, locationId, connectionId, b.enabled))); } catch (e) { return failure(e); }
}

/** GET [?months=1..36]: each month's leak tests and its compliance result (owners, partners, managers). */
export async function tankComplianceRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  const c = await signedIn(request, locationId, "read");
  if (c instanceof Response) return c;
  const params = new URL(request.url).searchParams, months = params.get("months");
  if (params.size > 1 || (params.size === 1 && (months === null || !/^\d{1,2}$/u.test(months) || Number(months) < 1 || Number(months) > 36))) return error("INVALID_REQUEST", 400);
  try { return json(await readTankCompliance(policyPool(), c.sessionId, locationId, months === null ? 12 : Number(months))); } catch (e) { return failure(e); }
}

/** POST: read the gauge now (the store computer at its next check-in within a minute, or the server). */
export async function tankGaugeReadNowRoute(request: Request, context: { params: Promise<{ locationId: string; connectionId: string }> }) {
  const { locationId, connectionId } = await context.params;
  const c = await signedIn(request, locationId, "write");
  if (c instanceof Response) return c;
  if (uuidString(connectionId) === null) return error("NOT_FOUND", 404);
  const b = await body(request, []);
  if (b === null) return error("INVALID_REQUEST", 400);
  try { return json(withCatalog(await requestTankGaugeRead(policyPool(), c.sessionId, locationId, connectionId))); } catch (e) { return failure(e); }
}

/** POST: a one-time pairing code for the store computer, shown once. */
export async function tankGaugePairingCodeRoute(request: Request, context: { params: Promise<{ locationId: string; connectionId: string }> }) {
  const { locationId, connectionId } = await context.params;
  const c = await signedIn(request, locationId, "write");
  if (c instanceof Response) return c;
  if (uuidString(connectionId) === null) return error("NOT_FOUND", 404);
  try {
    const b = await body(request, []);
    if (b === null) return error("INVALID_REQUEST", 400);
    const code = newPairingCode();
    const saved = await newTankGaugePairingCode(policyPool(), c.sessionId, locationId, connectionId, sha256Hex(code));
    return json({ code, expires_at: saved.expires_at, install: installCommands(appOrigin(), code) }, 201);
  } catch (e) { return failure(e); }
}

/** POST: remove a store computer. It stops at its next call. */
export async function tankGaugeRemoveDeviceRoute(request: Request, context: { params: Promise<{ locationId: string; connectionId: string; deviceId: string }> }) {
  const { locationId, connectionId, deviceId } = await context.params;
  const c = await signedIn(request, locationId, "write");
  if (c instanceof Response) return c;
  if (uuidString(connectionId) === null || uuidString(deviceId) === null) return error("NOT_FOUND", 404);
  try {
    const b = await body(request, []);
    if (b === null) return error("INVALID_REQUEST", 400);
    return json(withCatalog(await removeTankGaugeDevice(policyPool(), c.sessionId, locationId, connectionId, deviceId)));
  } catch (e) { return failure(e); }
}

/** GET: live tank levels, the gauge's deliveries next to the entered ones, and open alarms (anyone who sees Fuel). */
export async function tankLevelsRoute(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const { locationId } = await context.params;
  const c = await signedIn(request, locationId, "read");
  if (c instanceof Response) return c;
  if (new URL(request.url).searchParams.size) return error("INVALID_REQUEST", 400);
  try { return json(await readTankGaugeLive(policyPool(), c.sessionId, locationId)); } catch (e) { return failure(e); }
}

// --- The store computer -----------------------------------------------------------------------------------------

const deviceError = (code: string, status: number, message: string) => json({ code, message }, status);
const deviceRefused = () => deviceError("DEVICE_NOT_RECOGNIZED", 401, "This computer is not connected to a tank gauge. Pair it again with a new code.");
function deviceFailure(e: unknown): Response {
  if (databaseErrorConstraint(e) === "tank_gauge_device") return deviceRefused();
  const code = databaseErrorCode(e);
  return ["BM422", "22P02", "23514", "22007", "22008"].includes(code)
    ? deviceError("INVALID_REQUEST", 422, "The reading could not be saved.") : deviceError("UNAVAILABLE", 503, "Try again shortly.");
}
async function deviceJson(request: Request, maxBytes: number): Promise<unknown> {
  if (!posJsonRequest(request)) return null;
  return readPosJson(request, maxBytes).catch(() => null);
}
const text = (v: unknown, max: number, pattern?: RegExp): string | null =>
  typeof v === "string" && v.trim().length >= 1 && v.length <= max && !/[\u0000-\u001f\u007f]/u.test(v) && (pattern === undefined || pattern.test(v)) ? v.trim() : null;

/** Pairing a tank gauge code (called by the shared /connector/pair route when the code is not a register code). */
export async function pairTankGaugeComputer(input: { codeHash: string; tokenHash: string; name: string; agentVersion: string; platform: string }) {
  return pairTankGaugeDevice(policyPool(), input);
}

async function device(request: Request, limit: number): Promise<string | Response> {
  const token = bearerToken(request);
  if (token === null) return deviceRefused();
  const hash = sha256Hex(token);
  if (!connectorRateLimit(["tank-device", hash], limit)) return deviceError("RATE_LIMITED", 429, "Too many requests. Slow down.");
  return hash;
}

/** GET: how this computer reaches the gauge (with the security code), and whether to read now. */
export async function connectorTankConfigRoute(request: Request) {
  const hash = await device(request, 30);
  if (hash instanceof Response) return hash;
  try {
    const ctx = await tankGaugeDeviceContext(policyPool(), hash);
    const secrets = ctx.secrets_enc === null ? {} : openRegisterSecrets(registerSecret(), ctx.secrets_enc);
    const gauge = gaugeById(ctx.gauge), method = gauge === undefined ? undefined : methodOf(gauge, ctx.method);
    return json({ device_id: ctx.device_id, connection_id: ctx.connection_id, location_name: ctx.location_name, gauge: ctx.gauge, model: ctx.model,
      method: ctx.method, supported: method?.reader === "store_computer" && method.status === "ready", state: ctx.state, read_now: ctx.read_now,
      settings: { ...ctx.settings, ...(typeof secrets.security_code === "string" ? { security_code: secrets.security_code } : {}) } });
  } catch (e) { return deviceFailure(e); }
}

/** POST {agent_version, status, problem}: "I'm alive". Answers whether to read now. */
export async function connectorTankHeartbeatRoute(request: Request) {
  const hash = await device(request, 30);
  if (hash instanceof Response) return hash;
  const b = await deviceJson(request, 4096) as Record<string, unknown> | null;
  if (b === null || typeof b !== "object" || Object.keys(b).sort().join(",") !== "agent_version,problem,status") return deviceError("INVALID_REQUEST", 400, "The request could not be read.");
  const version = text(b.agent_version, 30, /^[0-9A-Za-z.+-]+$/u);
  const problem = b.problem === null ? null : text(b.problem, 300);
  const status = b.status;
  if (version === null || (b.problem !== null && problem === null) || !isObject(status) || JSON.stringify(status).length > 2000) {
    return deviceError("INVALID_REQUEST", 400, "The request could not be read.");
  }
  try { return json(await tankGaugeHeartbeat(policyPool(), { tokenHash: hash, agentVersion: version, status, problem })); }
  catch (e) { return deviceFailure(e); }
}

/** POST {replies: {i20100, i20200, i20500} | null, problem}: the gauge's raw answers. The app reads them. */
export async function connectorTankReadingsRoute(request: Request) {
  const hash = await device(request, 30);
  if (hash instanceof Response) return hash;
  const parsed = parseReadingBody(await deviceJson(request, MAX_READING_BYTES));
  if (parsed === null) return deviceError("INVALID_REQUEST", 400, "The reading could not be read.");
  try { return json(await receiveTankGaugeReading(policyPool(), hash, parsed.reading, parsed.problem)); }
  catch (e) { return deviceFailure(e); }
}
