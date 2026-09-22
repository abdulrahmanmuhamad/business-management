import { createHmac, timingSafeEqual } from "node:crypto";

const DOMAIN = "bm:payout-revision-cursor:v1";
const MAXIMUM_LENGTH = 2000;
const BASE64URL = /^[A-Za-z0-9_-]+$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const HASH = /^[0-9a-f]{64}$/u;

export interface PayoutRevisionCursorScope {
  readonly actorUserId: string;
  readonly sessionId: string;
  readonly tenantId: string;
  readonly locationId: string;
  readonly recordId: string;
  readonly supportGrantId: string | null;
  readonly authorityVersion: string;
}

export interface PayoutRevisionCursorState {
  readonly limit: number;
  readonly afterRevisionNumber: number;
}

export interface ParsedPayoutRevisionCursorState extends PayoutRevisionCursorState {
  readonly authorityChanged: boolean;
}

function strictObject(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  return Object.keys(object).length === keys.length && Object.keys(object).every((key) => keys.includes(key))
    ? object : null;
}

function key(secret: string): Buffer {
  if (Buffer.byteLength(secret, "utf8") < 32) throw new TypeError("Revision cursor signing secret is invalid.");
  return createHmac("sha256", secret).update(DOMAIN, "utf8").digest();
}

function tag(secret: string, signed: string): Buffer {
  return createHmac("sha256", key(secret)).update(signed, "utf8").digest();
}

function validScope(scope: PayoutRevisionCursorScope): boolean {
  return UUID.test(scope.actorUserId) && UUID.test(scope.sessionId) && UUID.test(scope.tenantId) &&
    UUID.test(scope.locationId) && UUID.test(scope.recordId) &&
    (scope.supportGrantId === null || UUID.test(scope.supportGrantId)) && HASH.test(scope.authorityVersion);
}

export function payoutRevisionCursorSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < 32) {
    throw new TypeError("Revision cursor signing secret is unavailable.");
  }
  return secret;
}

export function encodePayoutRevisionCursor(
  secret: string,
  scope: PayoutRevisionCursorScope,
  state: PayoutRevisionCursorState
): string {
  if (!validScope(scope) || !Number.isSafeInteger(state.limit) || state.limit < 1 || state.limit > 100 ||
      !Number.isSafeInteger(state.afterRevisionNumber) || state.afterRevisionNumber < 1) {
    throw new TypeError("Payout revision cursor state is invalid.");
  }
  const payload = { v: 1, a: scope.actorUserId, e: scope.sessionId, t: scope.tenantId,
    l: scope.locationId, r: scope.recordId, g: scope.supportGrantId, p: "payout-revisions:v1",
    q: scope.authorityVersion, n: state.limit, k: state.afterRevisionNumber };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signed = `v1.${encoded}`;
  const cursor = `${signed}.${tag(secret, signed).toString("base64url")}`;
  if (cursor.length > MAXIMUM_LENGTH) throw new TypeError("Payout revision cursor is too long.");
  return cursor;
}

export function parsePayoutRevisionCursor(
  value: string,
  secret: string,
  scope: PayoutRevisionCursorScope
): ParsedPayoutRevisionCursorState | null {
  if (!validScope(scope) || value.length < 1 || value.length > MAXIMUM_LENGTH) return null;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || !BASE64URL.test(parts[1] ?? "") ||
      !BASE64URL.test(parts[2] ?? "")) return null;
  const signed = `v1.${parts[1]}`;
  const supplied = Buffer.from(parts[2] as string, "base64url");
  if (supplied.length !== 32 || parts[2] !== supplied.toString("base64url") ||
      !timingSafeEqual(supplied, tag(secret, signed))) return null;
  try {
    const bytes = Buffer.from(parts[1] as string, "base64url");
    if (parts[1] !== bytes.toString("base64url")) return null;
    const p = strictObject(JSON.parse(bytes.toString("utf8")) as unknown,
      ["v", "a", "e", "t", "l", "r", "g", "p", "q", "n", "k"]);
    if (p === null || p.v !== 1 || p.a !== scope.actorUserId || p.e !== scope.sessionId ||
        p.t !== scope.tenantId || p.l !== scope.locationId || p.r !== scope.recordId ||
        p.g !== scope.supportGrantId || p.p !== "payout-revisions:v1" ||
        typeof p.q !== "string" || !HASH.test(p.q) ||
        !Number.isSafeInteger(p.n) || Number(p.n) < 1 || Number(p.n) > 100 ||
        !Number.isSafeInteger(p.k) || Number(p.k) < 1) return null;
    return {
      limit: Number(p.n),
      afterRevisionNumber: Number(p.k),
      authorityChanged: p.q !== scope.authorityVersion
    };
  } catch { return null; }
}
