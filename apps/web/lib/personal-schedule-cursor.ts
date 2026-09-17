import { createHmac, timingSafeEqual } from "node:crypto";
import type { PersonalScheduleKeyset } from "@bm/database";

const CURSOR_DOMAIN = "bm:personal-schedule-cursor:v1";
const CURSOR_PROJECTION = "personal-schedule:v1";
const MAXIMUM_CURSOR_LENGTH = 2000;
const BASE64URL = /^[A-Za-z0-9_-]+$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

export interface PersonalScheduleCursorScope {
  readonly actorUserId: string;
  readonly tenantId: string;
}

export interface PersonalScheduleCursorState {
  readonly membershipId: string;
  readonly membershipVersion: number;
  readonly projectionVersion: number;
  readonly limit: number;
  readonly after: PersonalScheduleKeyset;
}

export interface PersonalScheduleSnapshot {
  readonly membershipId: string;
  readonly membershipVersion: number;
  readonly projectionVersion: number;
}

interface PersonalScheduleCursorPayload {
  readonly v: 1;
  readonly a: string;
  readonly t: string;
  readonly p: typeof CURSOR_PROJECTION;
  readonly m: string;
  readonly mv: number;
  readonly pv: number;
  readonly l: number;
  readonly k: { readonly d: string; readonly s: string; readonly i: string };
}

function strictObject(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  return Object.keys(object).length === keys.length && Object.keys(object).every((key) => keys.includes(key))
    ? object : null;
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1;
}

function signingKey(secret: string): Buffer {
  if (new TextEncoder().encode(secret).length < 32) throw new TypeError("Cursor signing secret is invalid.");
  return createHmac("sha256", secret).update(CURSOR_DOMAIN, "utf8").digest();
}

function signature(secret: string, signed: string): Buffer {
  return createHmac("sha256", signingKey(secret)).update(signed, "utf8").digest();
}

function validKeyset(value: unknown): value is PersonalScheduleCursorPayload["k"] {
  const key = strictObject(value, ["d", "s", "i"]);
  if (key === null || typeof key.d !== "string" || typeof key.s !== "string" ||
      typeof key.i !== "string" || !DATE.test(key.d) || !INSTANT.test(key.s) || !UUID.test(key.i)) return false;
  const [year, month, day] = key.d.split("-").map(Number);
  const parsed = new Date(0);
  parsed.setUTCFullYear(year ?? 0, (month ?? 0) - 1, day ?? 0);
  parsed.setUTCHours(0, 0, 0, 0);
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === (month ?? 0) - 1 &&
    parsed.getUTCDate() === day && Number.isFinite(Date.parse(key.s));
}

export function personalScheduleCursorSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || new TextEncoder().encode(secret).length < 32) {
    throw new TypeError("Cursor signing secret is unavailable.");
  }
  return secret;
}

export function encodePersonalScheduleCursor(
  secret: string,
  scope: PersonalScheduleCursorScope,
  state: PersonalScheduleCursorState
): string {
  if (!UUID.test(state.membershipId) || !positiveInteger(state.membershipVersion) ||
      !positiveInteger(state.projectionVersion) || state.limit < 1 || state.limit > 100 ||
      !validKeyset({ d: state.after.localDate, s: state.after.resolvedStartAt, i: state.after.assignmentId })) {
    throw new TypeError("Personal schedule cursor state is invalid.");
  }
  const payload: PersonalScheduleCursorPayload = {
    v: 1,
    a: scope.actorUserId,
    t: scope.tenantId,
    p: CURSOR_PROJECTION,
    m: state.membershipId,
    mv: state.membershipVersion,
    pv: state.projectionVersion,
    l: state.limit,
    k: { d: state.after.localDate, s: state.after.resolvedStartAt, i: state.after.assignmentId }
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signed = `v1.${encoded}`;
  const token = `${signed}.${signature(secret, signed).toString("base64url")}`;
  if (token.length > MAXIMUM_CURSOR_LENGTH) throw new TypeError("Personal schedule cursor is too long.");
  return token;
}

export function parsePersonalScheduleCursor(
  value: string,
  secret: string,
  scope: PersonalScheduleCursorScope
): PersonalScheduleCursorState | null {
  if (value.length < 1 || value.length > MAXIMUM_CURSOR_LENGTH) return null;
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
      "v", "a", "t", "p", "m", "mv", "pv", "l", "k"
    ]);
    if (payload === null || payload.v !== 1 || payload.p !== CURSOR_PROJECTION ||
        payload.a !== scope.actorUserId || payload.t !== scope.tenantId ||
        typeof payload.m !== "string" || !UUID.test(payload.m) ||
        !positiveInteger(payload.mv) || !positiveInteger(payload.pv) ||
        !positiveInteger(payload.l) || payload.l > 100 || !validKeyset(payload.k)) return null;
    return {
      membershipId: payload.m,
      membershipVersion: payload.mv,
      projectionVersion: payload.pv,
      limit: payload.l,
      after: { localDate: payload.k.d, resolvedStartAt: payload.k.s, assignmentId: payload.k.i }
    };
  } catch {
    return null;
  }
}

export function personalScheduleCursorMatchesSnapshot(
  cursor: PersonalScheduleCursorState,
  snapshot: PersonalScheduleSnapshot
): boolean {
  return cursor.membershipId === snapshot.membershipId &&
    cursor.membershipVersion === snapshot.membershipVersion &&
    cursor.projectionVersion === snapshot.projectionVersion;
}
