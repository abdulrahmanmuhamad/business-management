import { createHmac, timingSafeEqual } from "node:crypto";

const CURSOR_DOMAIN = "bm:bounded-location-collection:v1";
const BASE64URL = /^[A-Za-z0-9_-]+$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const MAXIMUM_CURSOR_LENGTH = 2000;

export interface BoundedCursorScope {
  readonly actorUserId: string;
  readonly tenantId: string;
  readonly locationId: string;
  readonly supportGrantId: string | null;
  readonly collection: string;
  readonly filter: string;
}

export interface BoundedCursorState {
  readonly lastId: string;
  readonly snapshot: string | null;
}

interface Payload {
  readonly v: 1;
  readonly a: string;
  readonly t: string;
  readonly l: string;
  readonly g: string | null;
  readonly c: string;
  readonly f: string;
  readonly k: string;
  readonly s: string | null;
}

function key(secret: string): Buffer {
  if (new TextEncoder().encode(secret).length < 32) throw new TypeError("Cursor signing secret is invalid.");
  return createHmac("sha256", secret).update(CURSOR_DOMAIN, "utf8").digest();
}

function signature(secret: string, value: string): Buffer {
  return createHmac("sha256", key(secret)).update(value, "utf8").digest();
}

function exactObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 9 && keys.every((name) => ["v", "a", "t", "l", "g", "c", "f", "k", "s"].includes(name));
}

export function boundedCursorSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || new TextEncoder().encode(secret).length < 32) {
    throw new TypeError("Cursor signing secret is unavailable.");
  }
  return secret;
}

export function encodeBoundedCursor(
  secret: string,
  scope: BoundedCursorScope,
  state: BoundedCursorState
): string {
  if (!UUID.test(state.lastId) || (state.snapshot !== null && state.snapshot.length > 200)) {
    throw new TypeError("Cursor state is invalid.");
  }
  const payload: Payload = {
    v: 1, a: scope.actorUserId, t: scope.tenantId, l: scope.locationId,
    g: scope.supportGrantId, c: scope.collection, f: scope.filter,
    k: state.lastId, s: state.snapshot
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signed = `v1.${encoded}`;
  const token = `${signed}.${signature(secret, signed).toString("base64url")}`;
  if (token.length > MAXIMUM_CURSOR_LENGTH) throw new TypeError("Cursor is too long.");
  return token;
}

export function parseBoundedCursor(
  token: string,
  secret: string,
  scope: BoundedCursorScope
): BoundedCursorState | null {
  if (token.length < 1 || token.length > MAXIMUM_CURSOR_LENGTH) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || parts[1] === undefined || parts[2] === undefined ||
      !BASE64URL.test(parts[1]) || !BASE64URL.test(parts[2])) return null;
  const signed = `v1.${parts[1]}`;
  const supplied = Buffer.from(parts[2], "base64url");
  if (supplied.length !== 32 || supplied.toString("base64url") !== parts[2] ||
      !timingSafeEqual(supplied, signature(secret, signed))) return null;
  try {
    const bytes = Buffer.from(parts[1], "base64url");
    if (bytes.toString("base64url") !== parts[1]) return null;
    const payload = JSON.parse(bytes.toString("utf8")) as unknown;
    if (!exactObject(payload) || payload.v !== 1 || typeof payload.a !== "string" ||
        typeof payload.t !== "string" || typeof payload.l !== "string" ||
        (payload.g !== null && typeof payload.g !== "string") || typeof payload.c !== "string" ||
        typeof payload.f !== "string" || typeof payload.k !== "string" || !UUID.test(payload.k) ||
        (payload.s !== null && (typeof payload.s !== "string" || payload.s.length > 200)) ||
        payload.a !== scope.actorUserId || payload.t !== scope.tenantId ||
        payload.l !== scope.locationId || payload.g !== scope.supportGrantId ||
        payload.c !== scope.collection || payload.f !== scope.filter) return null;
    return { lastId: payload.k, snapshot: payload.s };
  } catch {
    return null;
  }
}
