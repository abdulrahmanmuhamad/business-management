import { randomUUID } from "node:crypto";
import {
  supportActions,
  supportModes,
  supportRecordTypes,
  type SupportAction,
  type SupportMode,
  type SupportRecordType
} from "@bm/domain";
import { databaseErrorCode } from "@bm/database";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export interface SupportRequestBody {
  readonly administrator_id: string;
  readonly location_ids: readonly string[];
  readonly actions: readonly SupportAction[];
  readonly fields: readonly string[];
  readonly starts_at: string;
  readonly ends_at: string;
  readonly notes?: string;
  readonly mode: SupportMode;
  readonly record_types: readonly SupportRecordType[];
}

export interface SupportApprovalBody {
  readonly expected_version: number;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly actions: readonly SupportAction[];
  readonly fields: readonly string[];
  readonly mode: SupportMode;
  readonly record_types: readonly SupportRecordType[];
}

export interface SupportCancellationBody {
  readonly expected_version: number;
  readonly notes?: string;
}

function strictObject(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  return Object.keys(object).every((key) => keys.includes(key)) ? object : null;
}

function uuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function uniqueEnumArray<T extends string>(
  value: unknown,
  allowed: readonly T[]
): value is readonly T[] {
  return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length &&
    value.every((item) => typeof item === "string" && allowed.includes(item as T));
}

function fields(value: unknown): value is readonly string[] {
  return Array.isArray(value) && new Set(value).size === value.length &&
    value.every((field) => typeof field === "string" && field.length >= 1 && field.length <= 100);
}

function notes(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string" && value.length <= 4000;
}

function positiveVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1;
}

export function isRfc3339Instant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(value);
  if (match === null || Number(match[1]) < 1 || !Number.isFinite(Date.parse(value))) return false;
  const date = new Date(0);
  date.setUTCFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  date.setUTCHours(0, 0, 0, 0);
  return date.getUTCFullYear() === Number(match[1]) &&
    date.getUTCMonth() === Number(match[2]) - 1 && date.getUTCDate() === Number(match[3]);
}

function supportScope(body: Record<string, unknown>): boolean {
  return uniqueEnumArray(body.actions, supportActions) && fields(body.fields) &&
    supportModes.includes(body.mode as SupportMode) &&
    uniqueEnumArray(body.record_types, supportRecordTypes) &&
    isRfc3339Instant(body.starts_at) && isRfc3339Instant(body.ends_at);
}

export function parseSupportRequestBody(value: unknown): SupportRequestBody | null {
  const body = strictObject(value, [
    "administrator_id", "location_ids", "actions", "fields", "starts_at", "ends_at",
    "notes", "mode", "record_types"
  ]);
  if (body === null || !uuid(body.administrator_id) || !Array.isArray(body.location_ids) ||
      body.location_ids.length === 0 || new Set(body.location_ids).size !== body.location_ids.length ||
      !body.location_ids.every(uuid) || !notes(body.notes) || !supportScope(body)) return null;
  return body as unknown as SupportRequestBody;
}

export function parseSupportApprovalBody(value: unknown): SupportApprovalBody | null {
  const body = strictObject(value, [
    "expected_version", "starts_at", "ends_at", "actions", "fields", "mode", "record_types"
  ]);
  return body !== null && positiveVersion(body.expected_version) && supportScope(body)
    ? body as unknown as SupportApprovalBody : null;
}

export function parseSupportCancellationBody(value: unknown): SupportCancellationBody | null {
  const body = strictObject(value, ["expected_version", "notes"]);
  return body !== null && positiveVersion(body.expected_version) && notes(body.notes)
    ? body as unknown as SupportCancellationBody : null;
}

export function isSupportJsonRequest(request: Request): boolean {
  const header = request.headers.get("content-type");
  if (header === null) return false;
  const [mediaType, ...parameters] = header.toLowerCase().split(";").map((part) => part.trim());
  return mediaType === "application/json" &&
    parameters.every((parameter) => parameter === "charset=utf-8");
}

export async function readSupportJson(request: Request, maximumBytes = 65_536): Promise<unknown> {
  if (request.body === null) throw new TypeError("Support JSON body is missing.");
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, text = "";
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maximumBytes) throw new TypeError("Support JSON body is too large.");
      text += decoder.decode(next.value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text) as unknown;
  } finally {
    reader.releaseLock();
  }
}

export function supportIdempotencyKey(request: Request): string | null {
  const key = request.headers.get("idempotency-key");
  return key !== null && key.length >= 1 && key.length <= 128 &&
    !/[\u0000-\u001f\u007f]/u.test(key) ? key : null;
}

export function supportError(
  code: "INVALID_REQUEST" | "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" |
    "VERSION_CONFLICT" | "IDEMPOTENCY_CONFLICT" | "STATE_CONFLICT" | "INVALID_FIELDS" |
    "RATE_LIMITED" | "UNAVAILABLE",
  status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503,
  message: string,
  headers: Readonly<Record<string, string>> = {}
): Response {
  return Response.json({ code, request_id: randomUUID(), message }, {
    status,
    headers: { "cache-control": "no-store, private", pragma: "no-cache", ...headers }
  });
}

export function supportDatabaseError(error: unknown): Response {
  if (error instanceof TypeError) {
    return supportError("INVALID_FIELDS", 422, "Support grant fields are not semantically valid.");
  }
  switch (databaseErrorCode(error)) {
    case "42501":
      return supportError("FORBIDDEN", 403, "Support grant management is not authorized.");
    case "BM404":
    case "P0002":
      return supportError("NOT_FOUND", 404, "The support grant scope was not found.");
    case "40001":
      return supportError("VERSION_CONFLICT", 409, "The support grant changed concurrently.");
    case "BM409":
      return supportError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key or state conflicts.");
    case "23505":
    case "55000":
      return supportError("STATE_CONFLICT", 409, "The support grant is not in the required state.");
    case "BM422":
    case "22023":
      return supportError("INVALID_FIELDS", 422, "Support grant fields are not semantically valid.");
    default:
      return supportError("UNAVAILABLE", 503, "Support grant management is temporarily unavailable.");
  }
}

export function supportRateLimitError(retryAfterSeconds: number): Response {
  return supportError("RATE_LIMITED", 429, "Too many support grant mutation attempts.", {
    "retry-after": Math.max(1, Math.ceil(retryAfterSeconds)).toString()
  });
}
