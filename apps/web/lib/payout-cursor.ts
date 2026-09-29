import { createHmac, timingSafeEqual } from "node:crypto";
import type { PayoutKeyset, PayoutTraversalContinuation } from "@bm/database";
import type { OperationStatusFilter } from "@bm/database";
import { isSafeDropBusinessDate, isSafeDropInstant } from "@bm/domain";

const DOMAIN = "bm:payout-cursor:v1";
const MAXIMUM_LENGTH = 2000;
const BASE64URL = /^[A-Za-z0-9_-]+$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const HASH = /^[0-9a-f]{64}$/u;

export interface PayoutCursorScope {
  readonly actorUserId: string;
  readonly sessionId: string;
  readonly tenantId: string;
  readonly locationId: string;
  readonly supportGrantId: string | null;
  readonly businessDate: string;
  readonly status?: OperationStatusFilter;
  readonly operationsAuthority: string;
  readonly payrollAuthority: string;
  readonly employeeAuthority: string;
}

export interface PayoutCursorState extends PayoutTraversalContinuation {
  readonly limit: number;
  readonly after: PayoutKeyset;
}
export interface ParsedPayoutCursorState extends PayoutCursorState { readonly authorityChanged: boolean }

function strictObject(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  return Object.keys(object).length === keys.length && Object.keys(object).every((key) => keys.includes(key))
    ? object : null;
}

function key(secret: string): Buffer {
  if (Buffer.byteLength(secret, "utf8") < 32) throw new TypeError("Cursor signing secret is invalid.");
  return createHmac("sha256", secret).update(DOMAIN, "utf8").digest();
}

function tag(secret: string, signed: string): Buffer {
  return createHmac("sha256", key(secret)).update(signed, "utf8").digest();
}

function validScope(scope: PayoutCursorScope): boolean {
  return UUID.test(scope.actorUserId) && UUID.test(scope.sessionId) && UUID.test(scope.tenantId) &&
    UUID.test(scope.locationId) && (scope.supportGrantId === null || UUID.test(scope.supportGrantId)) &&
    isSafeDropBusinessDate(scope.businessDate) &&
    ["active", "cancelled", "all"].includes(scope.status ?? "active") &&
    HASH.test(scope.operationsAuthority) &&
    HASH.test(scope.payrollAuthority) && HASH.test(scope.employeeAuthority);
}

function validKeyset(value: unknown): value is { o: string; r: string } {
  const object = strictObject(value, ["o", "r"]);
  return object !== null && isSafeDropInstant(object.o) && typeof object.r === "string" && UUID.test(object.r);
}

export function payoutCursorSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < 32) {
    throw new TypeError("Cursor signing secret is unavailable.");
  }
  return secret;
}

export function encodePayoutCursor(secret: string, scope: PayoutCursorScope, state: PayoutCursorState): string {
  if (!validScope(scope) || !UUID.test(state.snapshotId) || !isSafeDropInstant(state.asOf) ||
      !Number.isSafeInteger(state.limit) || state.limit < 1 || state.limit > 100 ||
      !validKeyset({ o: state.after.occurredAt, r: state.after.recordId })) {
    throw new TypeError("Payout cursor state is invalid.");
  }
  const payload = { v: 1, a: scope.actorUserId, e: scope.sessionId, t: scope.tenantId,
    l: scope.locationId, g: scope.supportGrantId, b: scope.businessDate, f: scope.status ?? "active", n: state.limit,
    oa: scope.operationsAuthority, pa: scope.payrollAuthority, ea: scope.employeeAuthority,
    s: state.snapshotId, z: state.asOf, k: { o: state.after.occurredAt, r: state.after.recordId } };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signed = `v1.${encoded}`;
  const cursor = `${signed}.${tag(secret, signed).toString("base64url")}`;
  if (cursor.length > MAXIMUM_LENGTH) throw new TypeError("Payout cursor is too long.");
  return cursor;
}

export function parsePayoutCursor(value: string, secret: string, scope: PayoutCursorScope): ParsedPayoutCursorState | null {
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
      ["v", "a", "e", "t", "l", "g", "b", "f", "n", "oa", "pa", "ea", "s", "z", "k"]);
    if (p === null || p.v !== 1 || p.a !== scope.actorUserId || p.e !== scope.sessionId ||
        p.t !== scope.tenantId || p.l !== scope.locationId || p.g !== scope.supportGrantId ||
        p.b !== scope.businessDate || p.f !== (scope.status ?? "active") ||
        typeof p.oa !== "string" || !HASH.test(p.oa) ||
        typeof p.pa !== "string" || !HASH.test(p.pa) || typeof p.ea !== "string" || !HASH.test(p.ea) ||
        !Number.isSafeInteger(p.n) || Number(p.n) < 1 || Number(p.n) > 100 ||
        typeof p.s !== "string" || !UUID.test(p.s) || !isSafeDropInstant(p.z) || !validKeyset(p.k)) return null;
    return { snapshotId: p.s, asOf: p.z, limit: Number(p.n),
      authorityChanged: p.oa !== scope.operationsAuthority || p.pa !== scope.payrollAuthority ||
        p.ea !== scope.employeeAuthority,
      after: { occurredAt: p.k.o, recordId: p.k.r } };
  } catch { return null; }
}
