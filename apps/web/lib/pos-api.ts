import { monthClosedResponse } from "./month-closed";
import { randomUUID } from "node:crypto";
import {
  OperationsConflictError,
  databaseErrorCode,
  type AuthenticatedPolicyContext,
  type PosReport,
  type SalesMutationReceipt
} from "@bm/database";
import { strictObjectBody, uuidString } from "./api-security";
import { isScheduleJsonRequest, readScheduleJson } from "./scheduling-api";

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const MONEY_MINOR_UNITS = /^(0|[1-9][0-9]{0,18})$/u;
const MAX_MONEY = 9_223_372_036_854_775_807n;
const PRIVATE_HEADERS = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export type PosSession = { readonly sessionId: string; readonly supportGrantId?: string };
export type Money = { readonly currency: string; readonly minor_units: string };
export type PosReportCreateBody = {
  readonly business_date: string;
  readonly shift_assignment_id: string | null;
  readonly evidence_id: string;
  readonly evidence_version: number;
  readonly replaces_report_id?: string | null;
  readonly override_note?: string;
  readonly expected_replaced_version?: number;
};
export type SalesCreateBody = {
  readonly business_date: string;
  readonly report_id: string;
  readonly report_version: number;
  readonly gross_sales: Money;
  readonly void_total: Money | null;
  readonly categories: readonly { readonly category_id: string; readonly amount: Money }[];
  readonly evidence_id: string;
};

function date(value: unknown): value is string {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return parsed.toISOString().slice(0, 10) === value;
}
function version(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1;
}
function note(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string" && value.length <= 4000;
}
function money(value: unknown): Money | null {
  const body = strictObjectBody(value, ["currency", "minor_units"]);
  if (body === null || typeof body.currency !== "string" || !/^[A-Z]{3}$/u.test(body.currency) ||
      typeof body.minor_units !== "string" || !MONEY_MINOR_UNITS.test(body.minor_units) ||
      BigInt(body.minor_units) > MAX_MONEY) return null;
  return { currency: body.currency, minor_units: body.minor_units };
}

export function parsePosReportCreate(value: unknown): PosReportCreateBody | null {
  const body = strictObjectBody(value, [
    "business_date", "shift_assignment_id", "evidence_id", "evidence_version",
    "replaces_report_id", "override_note", "expected_replaced_version"
  ]);
  if (body === null || !date(body.business_date) ||
      !(uuidString(body.shift_assignment_id) !== null || body.shift_assignment_id === null) ||
      uuidString(body.evidence_id) === null || !version(body.evidence_version) ||
      !note(body.override_note)) return null;
  const replaces = body.replaces_report_id;
  if (replaces === undefined || replaces === null) {
    if (body.expected_replaced_version !== undefined) return null;
  } else if (uuidString(replaces) === null || !version(body.expected_replaced_version)) {
    return null;
  }
  return {
    business_date: body.business_date,
    shift_assignment_id: body.shift_assignment_id,
    evidence_id: body.evidence_id,
    evidence_version: body.evidence_version,
    ...(replaces === undefined ? {} : { replaces_report_id: replaces }),
    ...(body.override_note === undefined ? {} : { override_note: body.override_note as string }),
    ...(body.expected_replaced_version === undefined ? {} : { expected_replaced_version: body.expected_replaced_version })
  } as PosReportCreateBody;
}

export function parseSalesCreate(value: unknown): SalesCreateBody | null {
  const body = strictObjectBody(value, [
    "business_date", "report_id", "report_version", "gross_sales", "void_total", "categories", "evidence_id"
  ]);
  const gross = body === null ? null : money(body.gross_sales);
  const voidTotal = body === null || body.void_total === null ? null : money(body.void_total);
  if (body === null || !date(body.business_date) || uuidString(body.report_id) === null ||
      !version(body.report_version) || gross === null || (body.void_total !== null && voidTotal === null) ||
      !Array.isArray(body.categories) || uuidString(body.evidence_id) === null) return null;
  if (body.void_total !== null && voidTotal?.currency !== gross.currency) return null;
  const categories = body.categories.map((category) => {
    const item = strictObjectBody(category, ["category_id", "amount"]);
    const amount = item === null ? null : money(item.amount);
    return item !== null && uuidString(item.category_id) !== null && amount !== null &&
      amount.currency === gross.currency ? { category_id: item.category_id, amount } : null;
  });
  if (categories.some((category) => category === null)) return null;
  const categoryValues = categories as { readonly category_id: string; readonly amount: Money }[];
  if (new Set(categoryValues.map((category) => category.category_id)).size !== categoryValues.length) return null;
  return {
    business_date: body.business_date,
    report_id: body.report_id as string,
    report_version: body.report_version,
    gross_sales: gross,
    void_total: voidTotal,
    categories: categoryValues,
    evidence_id: body.evidence_id as string
  };
}

export function posSession(current: { readonly session: { readonly session: { readonly id: string } };
  readonly policy: AuthenticatedPolicyContext }): PosSession {
  return current.policy.supportGrantId === undefined ? { sessionId: current.session.session.id }
    : { sessionId: current.session.session.id, supportGrantId: current.policy.supportGrantId };
}
export const posJsonRequest = isScheduleJsonRequest;
export const readPosJson = readScheduleJson;
export function parsePosIdempotencyKey(key: string | null): string | null {
  return key !== null && key.length >= 1 && key.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(key)
    ? key : null;
}
export function posIdempotencyKey(request: Request): string | null {
  return parsePosIdempotencyKey(request.headers.get("idempotency-key"));
}
export function validNoQuery(url: URL): boolean { return url.searchParams.size === 0; }
export function posPathId(value: string): string | null { return uuidString(value); }

export function posError(code: "INVALID_REQUEST" | "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" |
  "IDEMPOTENCY_CONFLICT" | "STATE_CONFLICT" | "INVALID_FIELDS" | "RATE_LIMITED" | "UNAVAILABLE",
  status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503, message: string,
  headers: Readonly<Record<string, string>> = {}) {
  return Response.json({ code, request_id: randomUUID(), message }, { status, headers: { ...PRIVATE_HEADERS, ...headers } });
}
export function posSuccess(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { ...PRIVATE_HEADERS, "x-request-id": randomUUID() } });
}
export function posRateLimitError(seconds: number) {
  return posError("RATE_LIMITED", 429, "Too many POS ingestion requests.", {
    "retry-after": Math.max(1, Math.ceil(seconds)).toString()
  });
}

export function posDatabaseError(error: unknown, exactNotFound = false): Response {
  const monthClosed = monthClosedResponse(error); if (monthClosed) return monthClosed;
  if (error instanceof OperationsConflictError) {
    return posError(error.conflictKind, 409, error.conflictKind === "STATE_CONFLICT"
      ? "The POS source conflicts with current state." : "The idempotency key conflicts with another request.");
  }
  if (error instanceof TypeError || error instanceof RangeError) {
    return posError("INVALID_FIELDS", 422, "POS ingestion fields are not semantically valid.");
  }
  switch (databaseErrorCode(error)) {
    case "BM403": return exactNotFound
      ? posError("NOT_FOUND", 404, "The requested POS report was not found.")
      : posError("FORBIDDEN", 403, "POS ingestion access is not authorized.");
    case "BM404": case "P0002": case "23503":
      return posError("NOT_FOUND", 404, "The requested POS ingestion scope was not found.");
    case "BM409": case "40001": case "55000":
      return posError("STATE_CONFLICT", 409, "The POS ingestion state changed. Restart the request.");
    case "23505":
      return posError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key conflicts with another request.");
    case "BM422": case "22003": case "22023": case "23514":
      return posError("INVALID_FIELDS", 422, "POS ingestion fields are not semantically valid.");
    default:
      return posError("UNAVAILABLE", 503, "POS ingestion is temporarily unavailable.");
  }
}

export function projectPosReport(value: PosReport) {
  return {
    id: value.id,
    version: value.version,
    business_date: value.business_date,
    evidence_id: value.evidence_id,
    evidence_version: value.evidence_version,
    submitted_by: value.submitted_by,
    submitted_at: value.submitted_at,
    shift_assignment_id: value.shift_assignment_id,
    receipt: value.receipt,
    review: value.review,
    supersedes_id: value.supersedes_id,
    ...(value.saved_sales === undefined ? {} : { saved_sales: value.saved_sales.state === "recorded"
      ? { state: value.saved_sales.state, id: value.saved_sales.id, version: value.saved_sales.version,
        void_total: value.saved_sales.void_total === null ? null : {
          currency: value.saved_sales.void_total.currency, minor_units: value.saved_sales.void_total.minor_units } }
      : { state: value.saved_sales.state } })
  } as const;
}
export function projectSalesReceipt(value: SalesMutationReceipt) {
  return { id: value.id, version: value.version, status: value.status, request_id: value.request_id } as const;
}
