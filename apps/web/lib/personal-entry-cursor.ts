import { createHmac, timingSafeEqual } from "node:crypto";
import type { OwnEntryKeyset, OwnEntryStatus, OwnEntryType } from "@bm/database";

const DOMAIN = "bm:personal-entry-cursor:v1";
const MAXIMUM_LENGTH = 2000;
const BASE64URL = /^[A-Za-z0-9_-]+$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const HASH = /^[0-9a-f]{64}$/u;

export interface PersonalEntryCursorScope {
  readonly actorUserId: string;
  readonly sessionId: string;
  readonly tenantId: string;
  readonly collection: "own-entries" | "own-entry-revisions";
  readonly status: OwnEntryStatus;
  readonly type: OwnEntryType;
  readonly limit: number;
  readonly recordId: string | null;
}
export type PersonalEntryCursorState =
  | { readonly kind: "entries"; readonly asOf: string; readonly authorityFence: string; readonly after: OwnEntryKeyset }
  | { readonly kind: "revisions"; readonly afterRevisionNumber: number };

function key(secret: string): Buffer {
  if (Buffer.byteLength(secret, "utf8") < 32) throw new TypeError("Cursor signing secret is invalid.");
  return createHmac("sha256", secret).update(DOMAIN, "utf8").digest();
}
function tag(secret: string, value: string): Buffer {
  return createHmac("sha256", key(secret)).update(value, "utf8").digest();
}
function validScope(scope: PersonalEntryCursorScope): boolean {
  return UUID.test(scope.actorUserId) && UUID.test(scope.sessionId) && UUID.test(scope.tenantId) &&
    ["active", "cancelled", "all"].includes(scope.status) &&
    ["safe_drop", "payout", "all"].includes(scope.type) &&
    Number.isSafeInteger(scope.limit) && scope.limit >= 1 && scope.limit <= 100 &&
    (scope.recordId === null || UUID.test(scope.recordId));
}
function validInstant(value: unknown): value is string {
  return typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/u.test(value) &&
    Number.isFinite(Date.parse(value));
}
function payload(scope: PersonalEntryCursorScope, state: PersonalEntryCursorState) {
  return { v: 1, a: scope.actorUserId, s: scope.sessionId, t: scope.tenantId,
    c: scope.collection, f: scope.status, y: scope.type, n: scope.limit, r: scope.recordId,
    ...(state.kind === "entries" ? { k: "entries", z: state.asOf, q: state.authorityFence,
      p: { z: state.after.firstSavedAt, k: state.after.kind, r: state.after.recordId } }
      : { k: "revisions", p: state.afterRevisionNumber }) };
}

export function personalEntryCursorSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < 32) {
    throw new TypeError("Cursor signing secret is unavailable.");
  }
  return secret;
}
export function encodePersonalEntryCursor(
  secret: string, scope: PersonalEntryCursorScope, state: PersonalEntryCursorState
): string {
  if (!validScope(scope) || (state.kind === "entries" &&
      (!validInstant(state.asOf) || !HASH.test(state.authorityFence) ||
       !validInstant(state.after.firstSavedAt) || !UUID.test(state.after.recordId))) ||
      (state.kind === "revisions" &&
       (!Number.isSafeInteger(state.afterRevisionNumber) || state.afterRevisionNumber < 1))) {
    throw new TypeError("Personal entry cursor state is invalid.");
  }
  const encoded = Buffer.from(JSON.stringify(payload(scope, state)), "utf8").toString("base64url");
  const signed = `v1.${encoded}`;
  const cursor = `${signed}.${tag(secret, signed).toString("base64url")}`;
  if (cursor.length > MAXIMUM_LENGTH) throw new TypeError("Personal entry cursor is too long.");
  return cursor;
}
export function parsePersonalEntryCursor(
  value: string, secret: string, scope: PersonalEntryCursorScope
): PersonalEntryCursorState | null {
  if (!validScope(scope) || value.length < 1 || value.length > MAXIMUM_LENGTH) return null;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || !BASE64URL.test(parts[1] ?? "") ||
      !BASE64URL.test(parts[2] ?? "")) return null;
  const signed = `v1.${parts[1]}`;
  const supplied = Buffer.from(parts[2] as string, "base64url");
  if (supplied.length !== 32 || parts[2] !== supplied.toString("base64url") ||
      !timingSafeEqual(supplied, tag(secret, signed))) return null;
  try {
    const decoded = Buffer.from(parts[1] as string, "base64url");
    if (parts[1] !== decoded.toString("base64url")) return null;
    const p = JSON.parse(decoded.toString("utf8")) as Record<string, unknown>;
    if (p.v !== 1 || p.a !== scope.actorUserId || p.s !== scope.sessionId ||
        p.t !== scope.tenantId || p.c !== scope.collection || p.f !== scope.status ||
        p.y !== scope.type || p.n !== scope.limit || p.r !== scope.recordId) return null;
    if (p.k === "entries" && scope.collection === "own-entries" && validInstant(p.z) &&
        typeof p.q === "string" && HASH.test(p.q) && p.p !== null && typeof p.p === "object") {
      const after = p.p as Record<string, unknown>;
      if (validInstant(after.z) && ["safe_drop", "payout"].includes(String(after.k)) &&
          typeof after.r === "string" && UUID.test(after.r)) {
        return { kind: "entries", asOf: p.z, authorityFence: p.q,
          after: { firstSavedAt: after.z, kind: after.k as "safe_drop" | "payout", recordId: after.r } };
      }
    }
    if (p.k === "revisions" && scope.collection === "own-entry-revisions" &&
        Number.isSafeInteger(p.p) && Number(p.p) >= 1) {
      return { kind: "revisions", afterRevisionNumber: Number(p.p) };
    }
    return null;
  } catch { return null; }
}
