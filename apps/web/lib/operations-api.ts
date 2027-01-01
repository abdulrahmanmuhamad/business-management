import { monthClosedResponse } from "./month-closed";
import { createHash } from "node:crypto";
import { databaseErrorCode, databaseErrorConstraint, OperationsConflictError, type OperationStatusFilter } from "@bm/database";
import { OperationsProjectionConflictError, SafeDropProjectionConflictError } from "./operations";
import {
  isScheduleJsonRequest,
  readScheduleJson,
  scheduleError,
  scheduleIdempotencyKey
} from "./scheduling-api";

export const isOperationsJsonRequest = isScheduleJsonRequest;
export const readOperationsJson = readScheduleJson;
export const safeDropIdempotencyKey = scheduleIdempotencyKey;
export const operationsIdempotencyKey = scheduleIdempotencyKey;

export function parseSafeDropLimit(value: string | null): number | null {
  if (value === null) return 50;
  return /^\d{1,3}$/u.test(value) && Number(value) >= 1 && Number(value) <= 100 ? Number(value) : null;
}
export const parseOperationsLimit = parseSafeDropLimit;

export function parseOperationStatus(value: string | null): OperationStatusFilter | null {
  if (value === null) return "active";
  return value === "active" || value === "cancelled" || value === "all" ? value : null;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).sort().join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function operationsAuthorityVersion(policy: unknown, domain: string): string {
  return createHash("sha256").update(domain).update("\0").update(canonical(policy)).digest("hex");
}

export function operationsError(
  code: "INVALID_REQUEST" | "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" |
    "IDEMPOTENCY_CONFLICT" | "STATE_CONFLICT" | "INVALID_FIELDS" | "RATE_LIMITED" | "UNAVAILABLE",
  status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503,
  message: string,
  headers: Readonly<Record<string, string>> = {},
  fields?: Readonly<Record<string, string>>
): Response {
  return scheduleError(code, status, message, headers, fields);
}

/** FX-02: a refused body's own fields, so the form can mark them and move focus to the first. Same code and status. */
export function operationsFieldsError(code: "INVALID_REQUEST" | "INVALID_FIELDS", status: 400 | 422, fallback: string, fields: Readonly<Record<string, string>>): Response {
  const names = Object.keys(fields);
  const message = names.length === 0 ? fallback : names.length === 1 ? (fields[names[0] ?? ""] ?? fallback) : "Check the highlighted fields.";
  return operationsError(code, status, message, {}, fields);
}

export function operationsRateLimitError(retryAfterSeconds: number): Response {
  return operationsError("RATE_LIMITED", 429, "Too many Operations mutation attempts.", {
    "retry-after": Math.max(1, Math.ceil(retryAfterSeconds)).toString()
  });
}

/** Changing an entry to PNC (migration 274): why the chosen day, or the change itself, was refused. */
function pncDayRefusal(error: unknown): Response | null {
  const { constraint, detail } = (error !== null && typeof error === "object" ? error : {}) as { constraint?: unknown; detail?: unknown };
  switch (constraint) {
    case "pnc_day_required":
      return operationsError("INVALID_FIELDS", 422, "Choose which day's PNC report this money goes on.", {}, { pnc_day: "Choose which day's PNC report this money goes on." });
    case "pnc_day_range":
      return operationsError("INVALID_FIELDS", 422, "Choose a PNC day up to today's, within the last year.", {}, { pnc_day: "Choose a PNC day up to today's, within the last year." });
    case "safe_drop_already_pnc": {
      const day = typeof detail === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(detail)
        ? new Date(`${detail}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }) : null;
      return operationsError("STATE_CONFLICT", 409, `This money is already on ${day === null ? "a PNC report" : `the PNC report for ${day}`}: it was moved there from Cash reconciliation. Changing the entry too would count it twice.`);
    }
    case "safe_drop_money_moved":
      return operationsError("STATE_CONFLICT", 409, "This money was already picked up or transferred in Cash reconciliation, so the entry can't be changed to PNC. Ask the owner to check Cash reconciliation first.");
    default: return null;
  }
}

export function operationsDatabaseError(
  error: unknown,
  operation: "create" | "correct" | "cancel" | "get" | "list" | "history"
): Response {
  const monthClosed = monthClosedResponse(error); if (monthClosed) return monthClosed;
  const pncDay = pncDayRefusal(error); if (pncDay) return pncDay;
  if (error instanceof OperationsConflictError) {
    return error.conflictKind === "STATE_CONFLICT"
      ? operationsError("STATE_CONFLICT", 409, "The requested operation conflicts with current state.")
      : operationsError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key conflicts with another request.");
  }
  if (error instanceof OperationsProjectionConflictError) {
    return operationsError("UNAVAILABLE", 503, "Operations are temporarily unavailable.");
  }
  if (error instanceof SafeDropProjectionConflictError) {
    return operationsError("STATE_CONFLICT", 409, "The Safe Drop snapshot changed. Restart pagination.");
  }
  if (error instanceof RangeError) {
    return operationsError("INVALID_FIELDS", 422, "Safe Drop fields are not semantically valid.");
  }
  if (error instanceof TypeError) {
    return operationsError("INVALID_REQUEST", 400, "Safe Drop request is malformed.");
  }
  if (error !== null && typeof error === "object" && "constraint" in error &&
      (error as { constraint?: unknown }).constraint === "large_amount_confirmation_required") {
    return operationsError("INVALID_FIELDS", 422,
      "This amount is above the location limit. A manager or owner must confirm it.", {},
      { amount: "Above the location limit. A manager or owner must confirm it." });
  }
  const gone = categoryGone(error, "category"); if (gone) return gone;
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
        : operationsError("STATE_CONFLICT", 409, "The Safe Drop state changed. Refresh and try again.");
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

/** A category that was removed, or is not this store's, since the form was opened (migration 293). */
function categoryGone(error: unknown, field: "category" | "purpose"): Response | null {
  const constraint = databaseErrorConstraint(error);
  if (constraint !== "entry_category_removed" && constraint !== "entry_category_missing") return null;
  const message = constraint === "entry_category_removed" ? "This category was removed. Choose another." : "This category isn’t at this store. Choose another.";
  return operationsError("INVALID_FIELDS", 422, message, {}, { [field]: message });
}

export function payoutDatabaseError(error: unknown, operation: "create" | "correct" | "cancel" | "get" | "list" | "history"): Response {
  const monthClosed = monthClosedResponse(error); if (monthClosed) return monthClosed;
  if (error instanceof OperationsConflictError) {
    return error.conflictKind === "IDEMPOTENCY_CONFLICT"
      ? operationsError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key conflicts with another request.")
      : operationsError("STATE_CONFLICT", 409, "The payout state changed. Restart pagination.");
  }
  if (error instanceof OperationsProjectionConflictError) {
    return operationsError("UNAVAILABLE", 503, "Payouts are temporarily unavailable.");
  }
  if (error instanceof TypeError || error instanceof RangeError) {
    return operationsError("INVALID_FIELDS", 422, "Payout fields are not semantically valid.");
  }
  const gone = categoryGone(error, "purpose"); if (gone) return gone;
  switch (databaseErrorCode(error)) {
    case "42501": return operationsError("FORBIDDEN", 403, "Payout access is not authorized.");
    case "BM404": case "P0002": case "23503":
      return operationsError("NOT_FOUND", 404, "The requested payout was not found.");
    case "BM409": case "40001": case "55000": return ["correct", "cancel", "history", "list"].includes(operation)
      ? operationsError("STATE_CONFLICT", 409, "The payout state changed. Restart pagination.")
      : operationsError("UNAVAILABLE", 503, "Payouts are temporarily unavailable.");
    case "BM422": case "22003": case "22023": case "23514":
      return operationsError("INVALID_FIELDS", 422, "Payout fields are not semantically valid.");
    default: return operationsError("UNAVAILABLE", 503, "Payouts are temporarily unavailable.");
  }
}

export function permanentVendorDatabaseError(error: unknown): Response {
  if (error instanceof OperationsConflictError) {
    return error.conflictKind === "STATE_CONFLICT"
      ? operationsError("STATE_CONFLICT", 409, "The vendor conflicts with current state.")
      : operationsError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key conflicts with another request.");
  }
  if (error instanceof OperationsProjectionConflictError) {
    return operationsError("UNAVAILABLE", 503, "Vendors are temporarily unavailable.");
  }
  if (error instanceof TypeError || error instanceof RangeError) {
    return operationsError("INVALID_FIELDS", 422, "Vendor fields are not semantically valid.");
  }
  switch (databaseErrorCode(error)) {
    case "42501": return operationsError("FORBIDDEN", 403, "Vendor access is not authorized.");
    case "BM404": case "P0002": case "23503":
      return operationsError("NOT_FOUND", 404, "The requested vendor was not found.");
    default: return operationsError("UNAVAILABLE", 503, "Vendors are temporarily unavailable.");
  }
}

/** Only a manager, partner or owner may confirm an amount above the location cap, and only by asking explicitly. */
export function largeAmountConfirmed(request: Request, role: string | undefined): boolean {
  return request.headers.get("x-bm-confirm-large-amount") === "yes" &&
    (role === "manager" || role === "partner" || role === "primary_owner");
}
