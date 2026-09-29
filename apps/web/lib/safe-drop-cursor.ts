import { createHmac, timingSafeEqual } from "node:crypto";
import type { SafeDropContinuation, SafeDropKeyset } from "@bm/database";
import type { OperationStatusFilter } from "@bm/database";
import { isSafeDropBusinessDate, isSafeDropInstant } from "@bm/domain";

const CURSOR_DOMAIN = "bm:safe-drop-cursor:v1";
const CURSOR_PROJECTION = "safe-drop-list:v1";
const MAXIMUM_CURSOR_LENGTH = 2000;
const BASE64URL = /^[A-Za-z0-9_-]+$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export interface SafeDropCursorScope {
  readonly actorUserId: string;
  readonly sessionId: string;
  readonly tenantId: string;
  readonly locationId: string;
  readonly supportGrantId: string | null;
  readonly businessDate: string;
  readonly status?: OperationStatusFilter;
}

export interface SafeDropCursorState extends SafeDropContinuation {
  readonly limit: number;
  readonly after: SafeDropKeyset;
}

interface SafeDropCursorPayload {
  readonly v: 1;
  readonly a: string;
  readonly e: string;
  readonly t: string;
  readonly l: string;
  readonly g: string | null;
  readonly b: string;
  readonly f: OperationStatusFilter;
  readonly p: typeof CURSOR_PROJECTION;
  readonly s: string;
  readonly o: string;
  readonly n: number;
  readonly k: { readonly o: string; readonly r: string };
}

function strictObject(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  return Object.keys(object).length === keys.length && Object.keys(object).every((key) => keys.includes(key))
    ? object : null;
}

function signingKey(secret: string): Buffer {
  if (new TextEncoder().encode(secret).length < 32) throw new TypeError("Cursor signing secret is invalid.");
  return createHmac("sha256", secret).update(CURSOR_DOMAIN, "utf8").digest();
}

function signature(secret: string, signed: string): Buffer {
  return createHmac("sha256", signingKey(secret)).update(signed, "utf8").digest();
}

function validKeyset(value: unknown): value is SafeDropCursorPayload["k"] {
  const keyset = strictObject(value, ["o", "r"]);
  return keyset !== null && isSafeDropInstant(keyset.o) &&
    typeof keyset.r === "string" && UUID.test(keyset.r);
}

function validScope(scope: SafeDropCursorScope): boolean {
  return UUID.test(scope.actorUserId) && UUID.test(scope.sessionId) && UUID.test(scope.tenantId) &&
    UUID.test(scope.locationId) && (scope.supportGrantId === null || UUID.test(scope.supportGrantId)) &&
    isSafeDropBusinessDate(scope.businessDate) &&
    ["active", "cancelled", "all"].includes(scope.status ?? "active");
}

export function safeDropCursorSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || new TextEncoder().encode(secret).length < 32) {
    throw new TypeError("Cursor signing secret is unavailable.");
  }
  return secret;
}

export function encodeSafeDropCursor(
  secret: string,
  scope: SafeDropCursorScope,
  state: SafeDropCursorState
): string {
  if (!validScope(scope) || !UUID.test(state.snapshotId) || !isSafeDropInstant(state.asOf) ||
      !Number.isSafeInteger(state.limit) || state.limit < 1 || state.limit > 100 ||
      !validKeyset({ o: state.after.occurredAt, r: state.after.recordId })) {
    throw new TypeError("Safe Drop cursor state is invalid.");
  }
  const payload: SafeDropCursorPayload = {
    v: 1,
    a: scope.actorUserId,
    e: scope.sessionId,
    t: scope.tenantId,
    l: scope.locationId,
    g: scope.supportGrantId,
    b: scope.businessDate,
    f: scope.status ?? "active",
    p: CURSOR_PROJECTION,
    s: state.snapshotId,
    o: state.asOf,
    n: state.limit,
    k: { o: state.after.occurredAt, r: state.after.recordId }
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signed = `v1.${encoded}`;
  const token = `${signed}.${signature(secret, signed).toString("base64url")}`;
  if (token.length > MAXIMUM_CURSOR_LENGTH) throw new TypeError("Safe Drop cursor is too long.");
  return token;
}

export function parseSafeDropCursor(
  value: string,
  secret: string,
  scope: SafeDropCursorScope
): SafeDropCursorState | null {
  if (!validScope(scope) || value.length < 1 || value.length > MAXIMUM_CURSOR_LENGTH) return null;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || parts[1] === undefined || parts[2] === undefined ||
      !BASE64URL.test(parts[1]) || !BASE64URL.test(parts[2])) return null;
  const signed = `v1.${parts[1]}`;
  const suppliedTag = Buffer.from(parts[2], "base64url");
  if (suppliedTag.length !== 32 || parts[2] !== suppliedTag.toString("base64url") ||
      !timingSafeEqual(suppliedTag, signature(secret, signed))) return null;
  try {
    const bytes = Buffer.from(parts[1], "base64url");
    if (parts[1] !== bytes.toString("base64url")) return null;
    const payload = strictObject(JSON.parse(bytes.toString("utf8")) as unknown, [
      "v", "a", "e", "t", "l", "g", "b", "f", "p", "s", "o", "n", "k"
    ]);
    if (payload === null || payload.v !== 1 || payload.p !== CURSOR_PROJECTION ||
        payload.a !== scope.actorUserId || payload.e !== scope.sessionId ||
        payload.t !== scope.tenantId || payload.l !== scope.locationId ||
        payload.g !== scope.supportGrantId || payload.b !== scope.businessDate ||
        payload.f !== (scope.status ?? "active") ||
        typeof payload.s !== "string" || !UUID.test(payload.s) || !isSafeDropInstant(payload.o) ||
        !Number.isSafeInteger(payload.n) || Number(payload.n) < 1 || Number(payload.n) > 100 ||
        !validKeyset(payload.k)) return null;
    return {
      snapshotId: payload.s,
      asOf: payload.o,
      limit: Number(payload.n),
      after: { occurredAt: payload.k.o, recordId: payload.k.r }
    };
  } catch {
    return null;
  }
}

export function safeDropCursorMatchesPage(
  cursor: SafeDropCursorState,
  page: { readonly snapshotId: string; readonly asOf: string }
): boolean {
  return cursor.snapshotId === page.snapshotId && cursor.asOf === page.asOf;
}
