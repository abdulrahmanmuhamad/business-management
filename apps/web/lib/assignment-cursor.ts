import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const CURSOR_DOMAIN = "bm:location-assignments-cursor:v1";
const CURSOR_PROJECTION = "current-published-assignments:v1";
const MAXIMUM_CURSOR_LENGTH = 2000;
const BASE64URL = /^[A-Za-z0-9_-]+$/u;

export interface AssignmentCursorScope {
  readonly actorUserId: string;
  readonly tenantId: string;
  readonly locationId: string;
  readonly supportGrantId: string | null;
}

export interface AssignmentCursorState {
  readonly snapshotFingerprint: string;
  readonly lastAssignmentId: string;
}

interface AssignmentCursorPayload {
  readonly v: 1;
  readonly a: string;
  readonly t: string;
  readonly l: string;
  readonly g: string | null;
  readonly p: typeof CURSOR_PROJECTION;
  readonly s: string;
  readonly k: string;
}

export class AssignmentSnapshotConflictError extends Error {
  public constructor() {
    super("The assignment projection changed during pagination.");
    this.name = "AssignmentSnapshotConflictError";
  }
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

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) =>
    `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
}

export function assignmentCursorSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || new TextEncoder().encode(secret).length < 32) {
    throw new TypeError("Cursor signing secret is unavailable.");
  }
  return secret;
}

export function canonicalAssignmentProjection<T extends { readonly id: string }>(items: readonly T[]): readonly T[] {
  return [...items].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

export function assignmentSnapshotFingerprint(items: readonly unknown[], snapshotIdentity: unknown = null): string {
  return createHash("sha256").update(canonicalJson({
    projection: snapshotIdentity,
    items
  }), "utf8").digest("base64url");
}

export function encodeAssignmentCursor(
  secret: string,
  scope: AssignmentCursorScope,
  state: AssignmentCursorState
): string {
  const payload: AssignmentCursorPayload = {
    v: 1,
    a: scope.actorUserId,
    t: scope.tenantId,
    l: scope.locationId,
    g: scope.supportGrantId,
    p: CURSOR_PROJECTION,
    s: state.snapshotFingerprint,
    k: state.lastAssignmentId
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signed = `v1.${encoded}`;
  const token = `${signed}.${signature(secret, signed).toString("base64url")}`;
  if (token.length > MAXIMUM_CURSOR_LENGTH) throw new TypeError("Assignment cursor is too long.");
  return token;
}

export function parseAssignmentCursor(
  value: string,
  secret: string,
  scope: AssignmentCursorScope
): AssignmentCursorState | null {
  if (value.length < 1 || value.length > MAXIMUM_CURSOR_LENGTH) return null;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || parts[1] === undefined || parts[2] === undefined ||
      !BASE64URL.test(parts[1]) || !BASE64URL.test(parts[2])) return null;
  const signed = `v1.${parts[1]}`;
  const suppliedTag = Buffer.from(parts[2], "base64url");
  if (suppliedTag.length !== 32 || parts[2] !== suppliedTag.toString("base64url")) return null;
  const expectedTag = signature(secret, signed);
  if (!timingSafeEqual(suppliedTag, expectedTag)) return null;
  try {
    const bytes = Buffer.from(parts[1], "base64url");
    if (parts[1] !== bytes.toString("base64url")) return null;
    const payload = strictObject(JSON.parse(bytes.toString("utf8")) as unknown, [
      "v", "a", "t", "l", "g", "p", "s", "k"
    ]);
    if (payload === null || payload.v !== 1 || payload.p !== CURSOR_PROJECTION ||
        typeof payload.a !== "string" || typeof payload.t !== "string" || typeof payload.l !== "string" ||
        (payload.g !== null && typeof payload.g !== "string") || typeof payload.s !== "string" ||
        typeof payload.k !== "string" || payload.s.length !== 43 || payload.k.length < 1 ||
        payload.a !== scope.actorUserId || payload.t !== scope.tenantId || payload.l !== scope.locationId ||
        payload.g !== scope.supportGrantId) return null;
    return { snapshotFingerprint: payload.s, lastAssignmentId: payload.k };
  } catch {
    return null;
  }
}

export function paginateAssignmentProjection<T extends { readonly id: string }>(input: {
  readonly items: readonly T[];
  readonly snapshotIdentity?: unknown;
  readonly limit: number;
  readonly cursor: AssignmentCursorState | null;
  readonly secret: string;
  readonly scope: AssignmentCursorScope;
}): { readonly items: readonly T[]; readonly nextCursor: string | null } {
  const items = canonicalAssignmentProjection(input.items);
  const fingerprint = assignmentSnapshotFingerprint(items, input.snapshotIdentity);
  if (input.cursor !== null && input.cursor.snapshotFingerprint !== fingerprint) {
    throw new AssignmentSnapshotConflictError();
  }
  const start = input.cursor === null
    ? 0 : items.findIndex((item) => item.id > (input.cursor?.lastAssignmentId ?? ""));
  const page = start < 0 ? [] : items.slice(start, start + input.limit);
  const last = page.at(-1);
  const hasMore = start >= 0 && start + page.length < items.length;
  return {
    items: page,
    nextCursor: hasMore && last !== undefined
      ? encodeAssignmentCursor(input.secret, input.scope, {
        snapshotFingerprint: fingerprint,
        lastAssignmentId: last.id
      }) : null
  };
}
