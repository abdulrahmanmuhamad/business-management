import { monthClosedResponse } from "./month-closed";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {
  OperationsConflictError,
  databaseErrorCode,
  type AdvanceProjection,
  type AdvanceRepaymentProjection,
  type AuthenticatedPolicyContext,
  type PayrollMutationReceipt
} from "@bm/database";
import { isScheduleJsonRequest, readScheduleJson, scheduleIdempotencyKey } from "./scheduling-api";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u;
const MONEY_MINOR_UNITS = /^[1-9][0-9]{0,18}$/u;
const MAX_MONEY = 9_223_372_036_854_775_807n;
const PRIVATE_HEADERS = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export type PayrollSession = { readonly sessionId: string; readonly supportGrantId?: string };
export type Money = { readonly currency: string; readonly minorUnits: string };

function strict(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  return Object.keys(body).every((key) => keys.includes(key)) ? body : null;
}
function uuid(value: unknown): value is string { return typeof value === "string" && UUID.test(value); }
function date(value: unknown): value is string {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return parsed.toISOString().slice(0, 10) === value;
}
function instant(value: unknown): value is string {
  return typeof value === "string" && INSTANT.test(value) && Number.isFinite(Date.parse(value));
}
function version(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1;
}
function note(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string" && value.length <= 4000;
}
function reason(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string" && value.trim().length >= 1 && value.length <= 4000;
}
function money(value: unknown): Money | null {
  const body = strict(value, ["currency", "minor_units"]);
  if (body === null || typeof body.currency !== "string" || !/^[A-Z]{3}$/u.test(body.currency) ||
      typeof body.minor_units !== "string" || !MONEY_MINOR_UNITS.test(body.minor_units) ||
      BigInt(body.minor_units) > MAX_MONEY) return null;
  return { currency: body.currency, minorUnits: body.minor_units };
}

export function parseAdvanceCreate(value: unknown) {
  const body = strict(value, ["requested_amount", "requested_date", "notes", "employee_location_id"]);
  const requestedAmount = body === null ? null : money(body.requested_amount);
  return body !== null && requestedAmount !== null && date(body.requested_date) &&
    uuid(body.employee_location_id) && note(body.notes)
    ? { employeeLocationId: body.employee_location_id, amount: requestedAmount,
      requestedDate: body.requested_date, notes: body.notes as string | undefined } : null;
}
export function parseManagerAdvanceCreate(value: unknown) {
  const body = strict(value, ["amount", "notes", "employee_location_id"]);
  const amount = body === null ? null : money(body.amount);
  return body !== null && amount !== null && uuid(body.employee_location_id) && note(body.notes)
    ? { employeeLocationId: body.employee_location_id, amount, notes: body.notes as string | undefined } : null;
}
export function parseAdvanceDecision(value: unknown): {
  readonly expectedVersion: number;
  readonly decision: "approve" | "reject";
  readonly reason?: string;
} | null {
  const body = strict(value, ["expected_version", "decision", "notes"]);
  return body !== null && version(body.expected_version) &&
    (body.decision === "approve" || body.decision === "reject") && note(body.notes)
    ? { expectedVersion: body.expected_version, decision: body.decision,
      ...(body.notes === undefined ? {} : { reason: body.notes as string }) } : null;
}
export function parseAdvanceCancellation(value: unknown) {
  const body = strict(value, ["expected_version", "notes"]);
  return body !== null && version(body.expected_version) && note(body.notes)
    ? { expectedVersion: body.expected_version, reason: body.notes as string | undefined } : null;
}
export function parsePayAllocation(value: unknown) {
  const body = strict(value, ["payment_event_id", "expected_payment_version", "pay_period_id", "advance_id", "amount", "employee_location_id"]);
  const amount = body === null ? null : money(body.amount);
  const hasPeriod = body !== null && uuid(body.pay_period_id);
  const hasAdvance = body !== null && uuid(body.advance_id);
  return body !== null && amount !== null && uuid(body.payment_event_id) && version(body.expected_payment_version) &&
    uuid(body.employee_location_id) && hasPeriod !== hasAdvance &&
    (hasPeriod || body.pay_period_id === null) && (hasAdvance || body.advance_id === null)
    ? { paymentEventId: body.payment_event_id, expectedPaymentVersion: body.expected_payment_version,
      employeeLocationId: body.employee_location_id, amount,
      ...(hasPeriod ? { payPeriodId: body.pay_period_id as string } : {}),
      ...(hasAdvance ? { advanceId: body.advance_id as string } : {}) } : null;
}
export function parseRepaymentCreate(value: unknown) {
  const body = strict(value, ["amount", "actual_repayment_at"]);
  const amount = body === null ? null : money(body.amount);
  return body !== null && amount !== null && instant(body.actual_repayment_at)
    ? { amount, actualRepaymentAt: body.actual_repayment_at } : null;
}
export function parseRepaymentReversal(value: unknown) {
  const body = strict(value, ["reason"]);
  return body !== null && reason(body.reason) ? { reason: (body.reason as string).trim() } : null;
}

/**
 * FX-02: which of the sender's own fields make a payroll body unreadable, with a message for each. Only fields a person
 * types or chooses are named; a malformed body (wrong keys, ids, versions) stays a plain refusal.
 */
const MONEY_PROBLEM = "Enter an amount above $0.00.", NOTE_PROBLEM = "Use 4,000 characters or fewer.";
export function payrollFieldProblems(parser: (value: unknown) => unknown, value: unknown): Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const body = value as Record<string, unknown>, problems: Record<string, string> = {};
  const amount = (name: string) => { if (money(body[name]) === null || (money(body[name])?.minorUnits ?? "0") === "0") problems[name] = MONEY_PROBLEM; };
  if (parser === parseAdvanceCreate) { amount("requested_amount"); if (!date(body.requested_date)) problems.requested_date = "Enter a valid date."; }
  if (parser === parseManagerAdvanceCreate || parser === parsePayAllocation || parser === parseRepaymentCreate) amount("amount");
  if (parser === parseRepaymentCreate && !instant(body.actual_repayment_at)) problems.actual_repayment_at = "Enter a valid date and time.";
  if ([parseAdvanceCreate, parseManagerAdvanceCreate, parseAdvanceDecision, parseAdvanceCancellation].includes(parser as never) && !note(body.notes)) problems.notes = NOTE_PROBLEM;
  if (parser === parseRepaymentReversal && !reason(body.reason)) problems.reason = "Give a reason (up to 4,000 characters).";
  return problems;
}

export const payrollJsonRequest = isScheduleJsonRequest;
export const readPayrollJson = readScheduleJson;
export const payrollIdempotencyKey = scheduleIdempotencyKey;
export function payrollSession(current: { readonly session: { readonly session: { readonly id: string } };
  readonly policy: AuthenticatedPolicyContext }): PayrollSession {
  return current.policy.supportGrantId === undefined ? { sessionId: current.session.session.id }
    : { sessionId: current.session.session.id, supportGrantId: current.policy.supportGrantId };
}
export function parseLimit(value: string | null): number | null {
  return value === null ? 50 : /^\d{1,3}$/u.test(value) && Number(value) >= 1 && Number(value) <= 100 ? Number(value) : null;
}
export function validCursorQuery(url: URL): boolean {
  return [...url.searchParams.keys()].every((key) => key === "cursor" || key === "limit") &&
    url.searchParams.getAll("cursor").length <= 1 && url.searchParams.getAll("limit").length <= 1;
}
export function validRepaymentQuery(url: URL): boolean {
  return [...url.searchParams.keys()].every((key) => key === "after_repayment_id" || key === "limit") &&
    url.searchParams.getAll("after_repayment_id").length <= 1 && url.searchParams.getAll("limit").length <= 1;
}
export function uuidString(value: string): string | null { return UUID.test(value) ? value : null; }

export function payrollError(code: "INVALID_REQUEST" | "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" |
  "IDEMPOTENCY_CONFLICT" | "STATE_CONFLICT" | "INVALID_FIELDS" | "RATE_LIMITED" | "UNAVAILABLE",
  status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503, message: string,
  headers: Readonly<Record<string, string>> = {}, fields?: Readonly<Record<string, string>>) {
  return Response.json({ code, request_id: randomUUID(), message, ...(fields !== undefined && Object.keys(fields).length > 0 ? { fields } : {}) },
    { status, headers: { ...PRIVATE_HEADERS, ...headers } });
}
export function payrollSuccess(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { ...PRIVATE_HEADERS, "x-request-id": randomUUID() } });
}
export function payrollRateLimitError(seconds: number) {
  return payrollError("RATE_LIMITED", 429, "Too many payroll requests.", { "retry-after": Math.max(1, Math.ceil(seconds)).toString() });
}
export function payrollDatabaseError(error: unknown, detail = false): Response {
  const monthClosed = monthClosedResponse(error); if (monthClosed) return monthClosed;
  if (error instanceof OperationsConflictError) return payrollError(error.conflictKind, 409, "The request conflicts with current payroll state.");
  if (error instanceof TypeError || error instanceof RangeError) return payrollError("INVALID_FIELDS", 422, "Payroll fields are not semantically valid.");
  switch (databaseErrorCode(error)) {
    case "BM403": return payrollError("FORBIDDEN", 403, "Payroll access is not authorized.");
    case "BM404": case "P0002": case "23503": return payrollError("NOT_FOUND", 404, "The requested payroll record was not found.");
    case "BM409": case "40001": case "55000": return payrollError("STATE_CONFLICT", 409, "The payroll state changed. Restart the request.");
    case "23505": return payrollError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key conflicts with another request.");
    case "BM422": case "22003": case "22023": case "23514": return payrollError("INVALID_FIELDS", 422, "Payroll fields are not semantically valid.");
    default: return payrollError("UNAVAILABLE", 503, detail ? "Payroll detail is temporarily unavailable." : "Payroll is temporarily unavailable.");
  }
}
export function payrollExactTargetError(error: unknown, notFoundMessage: string): Response {
  if (databaseErrorCode(error) === "BM403") return payrollError("NOT_FOUND", 404, notFoundMessage);
  return payrollDatabaseError(error, true);
}

function projectMoney(value: { readonly currency: string; readonly minor_units: string }) {
  return { currency: value.currency, minor_units: value.minor_units };
}
export function projectAdvance(value: AdvanceProjection) {
  return {
    id: value.id, version: value.version, subject_membership_id: value.subject_membership_id,
    source: value.source, amount: projectMoney(value.amount), state: value.state,
    payment_event_id: value.payment_event_id, payment_event_ids: [...value.payment_event_ids],
    location_id: value.location_id, requested_date: value.requested_date, created_at: value.created_at,
    requested_by: value.requested_by, ...(value.notes == null ? {} : { notes: value.notes }),
    payment_status: value.payment_status, employee_location_id: value.employee_location_id
  } as const;
}
export function projectReceipt(value: PayrollMutationReceipt) {
  return { id: value.id, version: value.version, status: value.status, request_id: value.request_id };
}
export function projectRepayment(value: AdvanceRepaymentProjection) {
  return { id: value.id, advance_id: value.advance_id, amount: projectMoney(value.amount),
    actual_repayment_at: value.actual_repayment_at, recorded_at: value.recorded_at,
    recorded_by: value.recorded_by, reversed_at: value.reversed_at, reversed_by: value.reversed_by };
}

export type PayrollCursorKind = "own_pay" | "own_advances" | "authorized_advances" | "team_pay";
export interface PayrollCursorScope {
  readonly kind: PayrollCursorKind;
  readonly actorUserId: string;
  readonly sessionId: string;
  readonly tenantId: string;
  readonly supportGrantId: string | null;
  readonly limit: number | null;
  /** Location-bound lists (team pay) only; a cursor never carries over to another location. */
  readonly locationId?: string;
}
export interface PayrollCursor {
  readonly v: 1;
  readonly kind: PayrollCursorKind;
  readonly after: string;
  readonly limit: number;
}
const CURSOR_DOMAIN = "bm:payroll-cursor:v1";
function cursorKey(secret: string) { return createHash("sha256").update(CURSOR_DOMAIN).update("\0").update(secret).digest(); }
export function payrollCursorSecret(env: NodeJS.ProcessEnv = process.env) {
  const secret = env.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32) throw new TypeError("Cursor signing secret is unavailable.");
  return secret;
}
export function encodePayrollCursor(secret: string, scope: PayrollCursorScope, cursor: PayrollCursor): string {
  if (scope.limit === null || cursor.limit !== scope.limit || cursor.kind !== scope.kind || !uuid(cursor.after)) {
    throw new TypeError("Payroll cursor scope is invalid.");
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cursorKey(secret), nonce);
  cipher.setAAD(Buffer.from(CURSOR_DOMAIN));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify({ scope, cursor }), "utf8"), cipher.final()]);
  const token = `v1.${nonce.toString("base64url")}.${encrypted.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
  if (token.length > 2000) throw new TypeError("Payroll cursor is too long.");
  return token;
}
export function parsePayrollCursor(value: string, secret: string, scope: PayrollCursorScope): PayrollCursor | null {
  if (value.length < 1 || value.length > 2000) return null;
  const [v, n, e, t, extra] = value.split(".");
  if (v !== "v1" || !n || !e || !t || extra !== undefined) return null;
  try {
    const nonce = Buffer.from(n, "base64url"), encrypted = Buffer.from(e, "base64url"), tag = Buffer.from(t, "base64url");
    if (nonce.length !== 12 || tag.length !== 16 || n !== nonce.toString("base64url") ||
        e !== encrypted.toString("base64url") || t !== tag.toString("base64url")) return null;
    const decipher = createDecipheriv("aes-256-gcm", cursorKey(secret), nonce);
    decipher.setAAD(Buffer.from(CURSOR_DOMAIN)); decipher.setAuthTag(tag);
    const decoded = JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8")) as {
      scope?: PayrollCursorScope; cursor?: PayrollCursor;
    };
    const stored = decoded.scope, cursor = decoded.cursor;
    if (stored === undefined || cursor === undefined) return null;
    if (stored.kind !== scope.kind || stored.actorUserId !== scope.actorUserId ||
      stored.sessionId !== scope.sessionId || stored.tenantId !== scope.tenantId ||
      stored.supportGrantId !== scope.supportGrantId || (stored.locationId ?? null) !== (scope.locationId ?? null) ||
      (scope.limit !== null && stored.limit !== scope.limit)) return null;
    return cursor.v === 1 && cursor.kind === scope.kind && uuid(cursor.after) &&
      (scope.limit === null || cursor.limit === scope.limit) ? cursor : null;
  } catch { return null; }
}
