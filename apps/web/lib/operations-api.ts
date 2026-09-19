import { databaseErrorCode } from "@bm/database";
import { SafeDropProjectionConflictError } from "./operations";
import {
  isScheduleJsonRequest,
  readScheduleJson,
  scheduleError,
  scheduleIdempotencyKey
} from "./scheduling-api";

export const isOperationsJsonRequest = isScheduleJsonRequest;
export const readOperationsJson = readScheduleJson;
export const safeDropIdempotencyKey = scheduleIdempotencyKey;

export function parseSafeDropLimit(value: string | null): number | null {
  if (value === null) return 50;
  return /^\d{1,3}$/u.test(value) && Number(value) >= 1 && Number(value) <= 100 ? Number(value) : null;
}

export function operationsError(
  code: "INVALID_REQUEST" | "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" |
    "IDEMPOTENCY_CONFLICT" | "STATE_CONFLICT" | "INVALID_FIELDS" | "RATE_LIMITED" | "UNAVAILABLE",
  status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503,
  message: string,
  headers: Readonly<Record<string, string>> = {}
): Response {
  return scheduleError(code, status, message, headers);
}

export function operationsRateLimitError(retryAfterSeconds: number): Response {
  return operationsError("RATE_LIMITED", 429, "Too many Safe Drop mutation attempts.", {
    "retry-after": Math.max(1, Math.ceil(retryAfterSeconds)).toString()
  });
}

export function operationsDatabaseError(error: unknown, operation: "create" | "get" | "list"): Response {
  if (error instanceof SafeDropProjectionConflictError) {
    return operationsError("STATE_CONFLICT", 409, "The Safe Drop snapshot changed. Restart pagination.");
  }
  if (error instanceof RangeError) {
    return operationsError("INVALID_FIELDS", 422, "Safe Drop fields are not semantically valid.");
  }
  if (error instanceof TypeError) {
    return operationsError("INVALID_REQUEST", 400, "Safe Drop request is malformed.");
  }
  switch (databaseErrorCode(error)) {
    case "42501":
      return operationsError("FORBIDDEN", 403, "Safe Drop access is not authorized.");
    case "BM404":
    case "P0002":
    case "23503":
      return operationsError("NOT_FOUND", 404, "The requested Safe Drop scope was not found.");
    case "23505":
      return operationsError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key conflicts with another request.");
    case "BM409":
    case "40001":
    case "55000":
      return operation === "create"
        ? operationsError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key conflicts with another request.")
        : operationsError("STATE_CONFLICT", 409, "The Safe Drop snapshot changed. Restart pagination.");
    case "BM422":
    case "22003":
    case "22023":
    case "23514":
      return operationsError("INVALID_FIELDS", 422, "Safe Drop fields are not semantically valid.");
    case "BM503":
    default:
      return operationsError("UNAVAILABLE", 503, "Safe Drops are temporarily unavailable.");
  }
}
