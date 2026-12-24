import { monthClosedResponse } from "./month-closed";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { isPasskeyStepUp, PASSKEY_STEP_UP_MESSAGE,
  OperationsConflictError,
  TimekeepingAuthorizationError,
  databaseErrorCode,
  type AuthenticatedPolicyContext,
  type BreakInterval,
  type EmployeeLocationProjection,
  type MutationReceipt,
  type OwnEmployeeLocationProjection,
  type TimeLogProjection,
  type UnscheduledWorkProjection,
  type WeeklyWorkforceComparison,
  type WeeklyWorkforceStatus,
  type WorkforceContinuation
} from "@bm/database";
import { isScheduleJsonRequest, readScheduleJson, scheduleIdempotencyKey } from "./scheduling-api";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u;
const QUANTITY = /^(0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/u;
const PRIVATE_HEADERS = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export type WorkforceSession = { readonly sessionId: string; readonly supportGrantId?: string };
export type WorkBody = { readonly employeeLocationId: string; readonly shiftAssignmentId: string;
  readonly startsAt: string; readonly endsAt: string; readonly breaks: readonly BreakInterval[]; readonly notes?: string };
export type CorrectionBody = Omit<WorkBody, "employeeLocationId" | "shiftAssignmentId"> & { readonly expectedVersion: number };
export type UnscheduledBody = { readonly employeeLocationId: string; readonly startsAt: string; readonly endsAt: string;
  readonly breaks: readonly BreakInterval[]; readonly reason: string };
export type UnscheduledCorrectionBody = Omit<UnscheduledBody, "employeeLocationId"> & { readonly expectedVersion: number };

function strict(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  return Object.keys(body).every((key) => keys.includes(key)) ? body : null;
}
function uuid(value: unknown): value is string { return typeof value === "string" && UUID.test(value); }
function instant(value: unknown): value is string { return typeof value === "string" && INSTANT.test(value) && Number.isFinite(Date.parse(value)); }
function date(value: unknown): value is string {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number); const parsed = new Date(0);
  if (y === undefined || m === undefined || d === undefined || y < 1) return false;
  parsed.setUTCFullYear(y, m - 1, d); parsed.setUTCHours(0, 0, 0, 0);
  return parsed.getUTCFullYear() === y && parsed.getUTCMonth() === m - 1 && parsed.getUTCDate() === d;
}
function version(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 1; }
function note(value: unknown): value is string | undefined { return value === undefined || typeof value === "string" && value.length <= 4000; }
function breaks(value: unknown): readonly BreakInterval[] | null {
  if (!Array.isArray(value) || value.length > 30) return null;
  const output: BreakInterval[] = [];
  for (const candidate of value) {
    const item = strict(candidate, ["starts_at", "ends_at"]);
    if (item === null || !instant(item.starts_at) || !instant(item.ends_at)) return null;
    output.push({ startsAt: item.starts_at, endsAt: item.ends_at });
  }
  return output;
}
function workFields(body: Record<string, unknown>) {
  const parsedBreaks = breaks(body.breaks);
  if (!instant(body.starts_at) || !instant(body.ends_at) || parsedBreaks === null || !note(body.notes)) return null;
  return { startsAt: body.starts_at, endsAt: body.ends_at, breaks: parsedBreaks,
    ...(body.notes === undefined ? {} : { notes: body.notes as string }) };
}
export function parseTimeLogCreate(value: unknown): WorkBody | null {
  const body = strict(value, ["employee_location_id", "shift_assignment_id", "starts_at", "ends_at", "breaks", "notes"]);
  const common = body === null ? null : workFields(body);
  return body !== null && common !== null && uuid(body.employee_location_id) && uuid(body.shift_assignment_id)
    ? { ...common, employeeLocationId: body.employee_location_id, shiftAssignmentId: body.shift_assignment_id } : null;
}
export function parseTimeLogCorrection(value: unknown): CorrectionBody | null {
  const body = strict(value, ["expected_version", "starts_at", "ends_at", "breaks", "notes"]);
  const common = body === null ? null : workFields(body);
  return body !== null && common !== null && version(body.expected_version)
    ? { ...common, expectedVersion: body.expected_version } : null;
}
export function parseUnscheduledCreate(value: unknown): UnscheduledBody | null {
  const body = strict(value, ["employee_location_id", "starts_at", "ends_at", "breaks", "reason"]);
  const common = body === null ? null : workFields(body);
  return body !== null && common !== null && uuid(body.employee_location_id) && typeof body.reason === "string" &&
    body.reason.trim().length >= 1 && body.reason.trim().length <= 4000
    ? { employeeLocationId: body.employee_location_id, startsAt: common.startsAt, endsAt: common.endsAt,
      breaks: common.breaks, reason: body.reason } : null;
}
export function parseUnscheduledCorrection(value: unknown): UnscheduledCorrectionBody | null {
  const body = strict(value, ["expected_version", "starts_at", "ends_at", "breaks", "reason"]);
  const common = body === null ? null : workFields(body);
  return body !== null && common !== null && version(body.expected_version) && typeof body.reason === "string" &&
    body.reason.trim().length >= 1 && body.reason.trim().length <= 4000
    ? { expectedVersion: body.expected_version, startsAt: common.startsAt, endsAt: common.endsAt,
      breaks: common.breaks, reason: body.reason } : null;
}
export function parseCancellation(value: unknown): { expectedVersion: number; notes?: string } | null {
  const body = strict(value, ["expected_version", "notes"]);
  return body !== null && version(body.expected_version) && note(body.notes)
    ? { expectedVersion: body.expected_version, ...(body.notes === undefined ? {} : { notes: body.notes as string }) } : null;
}
export function parseDecision(value: unknown): { expectedVersion: number; decision: "approve" | "reject"; notes?: string } | null {
  const body = strict(value, ["expected_version", "decision", "notes"]);
  return body !== null && version(body.expected_version) && (body.decision === "approve" || body.decision === "reject") && note(body.notes)
    ? { expectedVersion: body.expected_version, decision: body.decision,
      ...(body.notes === undefined ? {} : { notes: body.notes as string }) } : null;
}
export function parseEmployeeLocationCreate(value: unknown) {
  const body = strict(value, ["subject_membership_id", "effective_from"]);
  return body !== null && uuid(body.subject_membership_id) && date(body.effective_from)
    ? { subjectMembershipId: body.subject_membership_id, effectiveFrom: body.effective_from } : null;
}
export function parseEmployeeLocationChange(value: unknown) {
  const body = strict(value, ["expected_version", "status", "payroll_state", "employer_workweek_group_id"]);
  return body !== null && version(body.expected_version) && (body.status === "active" || body.status === "inactive") &&
    ["configuration_required", "configured", "inactive"].includes(body.payroll_state as string) &&
    (body.employer_workweek_group_id === null || uuid(body.employer_workweek_group_id))
    ? { expectedVersion: body.expected_version, status: body.status as "active" | "inactive",
      payrollState: body.payroll_state as "configuration_required" | "configured" | "inactive",
      employerWorkweekGroupId: body.employer_workweek_group_id as string | null } : null;
}
export function parseRate(value: unknown) {
  const body = strict(value, ["hourly_rate", "currency", "effective_from", "effective_until", "employee_location_id"]);
  return body !== null && typeof body.hourly_rate === "string" && QUANTITY.test(body.hourly_rate) &&
    typeof body.currency === "string" && /^[A-Z]{3}$/u.test(body.currency) && instant(body.effective_from) &&
    (body.effective_until === null || instant(body.effective_until)) && uuid(body.employee_location_id)
    ? { hourlyRate: body.hourly_rate, currency: body.currency, effectiveFrom: body.effective_from,
      effectiveUntil: body.effective_until as string | null,
      employeeLocationId: body.employee_location_id } : null;
}
export function parsePayday(value: unknown) {
  const body = strict(value, ["period_start", "period_end", "pay_date", "workweek_policy_id", "employee_location_id", "schedule_label"]);
  return body !== null && date(body.period_start) && date(body.period_end) && date(body.pay_date) &&
    (body.workweek_policy_id === null || uuid(body.workweek_policy_id)) && uuid(body.employee_location_id) &&
    typeof body.schedule_label === "string" && body.schedule_label.trim().length >= 1 && body.schedule_label.trim().length <= 200
    ? { periodStart: body.period_start, periodEnd: body.period_end, payDate: body.pay_date,
      workweekPolicyId: body.workweek_policy_id as string | null, employeeLocationId: body.employee_location_id,
      scheduleLabel: body.schedule_label } : null;
}

export const workforceJsonRequest = isScheduleJsonRequest;
export const readWorkforceJson = readScheduleJson;
export const workforceIdempotencyKey = scheduleIdempotencyKey;
export function workforceSession(current: { readonly session: { readonly session: { readonly id: string } };
  readonly policy: AuthenticatedPolicyContext }): WorkforceSession {
  return current.policy.supportGrantId === undefined ? { sessionId: current.session.session.id }
    : { sessionId: current.session.session.id, supportGrantId: current.policy.supportGrantId };
}
export function parseWorkforceLimit(value: string | null): number | null {
  return value === null ? 50 : /^\d{1,3}$/u.test(value) && Number(value) >= 1 && Number(value) <= 100 ? Number(value) : null;
}
export function validListQuery(url: URL): boolean {
  return [...url.searchParams.keys()].every((key) => key === "cursor" || key === "limit") &&
    url.searchParams.getAll("cursor").length <= 1 && url.searchParams.getAll("limit").length <= 1;
}
export function workforceError(code: "INVALID_REQUEST" | "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" |
  "IDEMPOTENCY_CONFLICT" | "STATE_CONFLICT" | "INVALID_FIELDS" | "RATE_LIMITED" | "UNAVAILABLE" | "PASSKEY_REQUIRED",
  status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503, message: string,
  headers: Readonly<Record<string, string>> = {}) {
  return Response.json({ code, request_id: randomUUID(), message }, { status, headers: { ...PRIVATE_HEADERS, ...headers } });
}
export function workforceSuccess(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { ...PRIVATE_HEADERS, "x-request-id": randomUUID() } });
}
export function workforceRateLimitError(seconds: number) {
  return workforceError("RATE_LIMITED", 429, "Too many workforce requests.", { "retry-after": Math.max(1, Math.ceil(seconds)).toString() });
}
// Our own input checks (TypeError / RangeError from the timekeeping module) are about the times entered: say which.
const timeProblems: readonly (readonly [string, string])[] = [
  ["endsAt must be after startsAt.", "The end must be after the start."],
  ["breaks must be ordered, non-overlapping, and inside the work interval.", "Each break must be inside your start and end, one after another."],
  ["Breaks must be ordered and inside the work interval.", "Each break must be inside your start and end, one after another."],
  ["Work interval or breaks are invalid.", "Check the start, end and break times."],
  ["breaks must contain at most 30 intervals.", "Enter at most 30 breaks."],
  ["notes exceeds 4000 characters.", "Notes can be at most 4000 characters."]
];
function timeRefusal(error: unknown): Response | null {
  if (!(error instanceof TypeError || error instanceof RangeError)) return null;
  const found = timeProblems.find(([text]) => error.message === text);
  return found === undefined ? null : workforceError("INVALID_FIELDS", 422, found[1]);
}

export function workforceDatabaseError(error: unknown, detail = false): Response {
  if (isPasskeyStepUp(error)) return workforceError("PASSKEY_REQUIRED", 403, PASSKEY_STEP_UP_MESSAGE);
  const monthClosed = monthClosedResponse(error); if (monthClosed) return monthClosed;
  const refusal = timeRefusal(error);
  if (refusal !== null) return refusal;
  if (error instanceof TimekeepingAuthorizationError) return workforceError("FORBIDDEN", 403, "You can't make this change. Ask the owner if you think you should be able to.");
  if (error instanceof OperationsConflictError) return workforceError(error.conflictKind, 409, "Someone changed this a moment ago. Refresh and try again.");
  if (error instanceof TypeError || error instanceof RangeError) return workforceError("INVALID_FIELDS", 422, "Check the times and try again.");
  // Extra time over an existing time record would count those hours twice (owner, 17 Dec 2026; migration 268).
  if (databaseErrorCode(error) === "BM409" && error !== null && typeof error === "object" && "constraint" in error && error.constraint === "extra_time_overlaps_recorded") {
    return workforceError("STATE_CONFLICT", 409, "Some of these hours are already recorded for that day, so they can't be added twice. Only the hours that aren't recorded yet can be sent or approved.");
  }
  // A person's own time beyond their clock is paid only once approved (owner, 23 Dec 2026; migration 282).
  if (error !== null && typeof error === "object" && "constraint" in error && error.constraint === "own_time_needs_approval") {
    return workforceError("INVALID_FIELDS", 422, "This adds time that is not on your clock, so a manager or the owner has to approve it. Use Fix my time or Ask for extra time to send it.");
  }
  switch (databaseErrorCode(error)) {
    case "BM403": return workforceError("FORBIDDEN", 403, "You can't make this change. Ask the owner if you think you should be able to.");
    case "BM404": case "P0002": case "23503": return workforceError("NOT_FOUND", 404, "This record isn't here any more. Refresh the page.");
    case "BM409": case "40001": case "55000": return workforceError("STATE_CONFLICT", 409, "Someone changed this a moment ago. Refresh and try again.");
    case "23505": return workforceError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key conflicts with another request.");
    case "BM422": case "22003": case "22023": case "23514": return workforceError("INVALID_FIELDS", 422, "Check the times and try again.");
    default: return workforceError("UNAVAILABLE", 503, detail ? "Workforce detail is temporarily unavailable." : "Workforce is temporarily unavailable.");
  }
}

export function projectTimeLog(value: TimeLogProjection) { return {
  id: value.id, version: value.version, subject_membership_id: value.subject_membership_id, created_at: value.created_at,
  location_id: value.location_id, shift_assignment_id: value.shift_assignment_id, starts_at: value.starts_at, ends_at: value.ends_at,
  breaks: value.breaks.map((item) => ({ starts_at: item.starts_at, ends_at: item.ends_at })),
  ...(value.notes === undefined ? {} : { notes: value.notes }), planned_start: value.planned_start, planned_end: value.planned_end,
  worked_seconds: value.worked_seconds, flags: [...value.flags], employee_location_id: value.employee_location_id,
  unscheduled_work_id: value.unscheduled_work_id, authorization_basis: value.authorization_basis,
  worked_minutes_exact: { whole_minutes: value.worked_minutes_exact.whole_minutes,
    remaining_seconds: value.worked_minutes_exact.remaining_seconds }, editable_until: value.editable_until,
  original_author_id: value.original_author_id } as const; }
export function projectUnscheduled(value: UnscheduledWorkProjection) { return {
  employee_location_id: value.employee_location_id, starts_at: value.starts_at, ends_at: value.ends_at,
  breaks: value.breaks.map((item) => ({ starts_at: item.starts_at, ends_at: item.ends_at })), reason: value.reason,
  id: value.id, version: value.version, subject_membership_id: value.subject_membership_id, location_id: value.location_id,
  original_author_id: value.original_author_id, created_at: value.created_at, editable_until: value.editable_until,
  cancellation_notes: value.cancellation_notes,
  state: value.state, reviewed_by: value.reviewed_by, reviewed_at: value.reviewed_at,
  approved_time_log_id: value.approved_time_log_id, grants_live_access: false } as const; }
export function projectEmployeeLocation(value: EmployeeLocationProjection) { return { id: value.id, tenant_id: value.tenant_id,
  location_id: value.location_id, subject_membership_id: value.subject_membership_id, version: value.version,
  status: value.status, payroll_state: value.payroll_state, employer_workweek_group_id: value.employer_workweek_group_id }; }
export function projectOwnEmployeeLocation(value: OwnEmployeeLocationProjection) { return { id: value.id, location_id: value.location_id,
  location_name: value.location_name, timezone: value.timezone, status: value.status }; }
export function projectReceipt(value: MutationReceipt) { return { id: value.id, version: value.version, status: value.status, request_id: value.request_id }; }

export interface WeeklyWorkforceCursorScope {
  readonly mode: "self" | "management";
  readonly actorUserId: string;
  readonly sessionId: string;
  readonly tenantId: string;
  readonly supportGrantId: string | null;
  readonly locationId: string;
  readonly weekStart: string;
  readonly employeeLocationId: string | null;
  readonly statuses: readonly WeeklyWorkforceStatus[];
  readonly limit: number | null;
}

export interface WeeklyWorkforceCursorState {
  readonly v: 1;
  readonly asOf: string;
  readonly headFence: string;
  readonly after: {
    readonly sortAt: string;
    readonly sortKind: 1 | 2 | 3;
    readonly rowId: string;
  };
}

const WEEKLY_CURSOR_DOMAIN = "bm:weekly-workforce-cursor:v1";
// The first database as_of fixes expiry for the entire traversal. Later pages
// cannot refresh the window. Injectable server time enables boundary tests.
export const WEEKLY_CURSOR_LIFETIME_MS = 15 * 60 * 1000;
function weeklyCursorUnexpired(asOf: string, now: number): boolean {
  const issued = Date.parse(asOf);
  return Number.isFinite(now) && issued <= now && now < issued + WEEKLY_CURSOR_LIFETIME_MS;
}
function weeklyCursorKey(secret: string) {
  return createHash("sha256").update(WEEKLY_CURSOR_DOMAIN).update("\0").update(secret).digest();
}
function exactWeeklyScope(stored: WeeklyWorkforceCursorScope, requested: WeeklyWorkforceCursorScope): boolean {
  return stored.mode === requested.mode && stored.actorUserId === requested.actorUserId &&
    stored.sessionId === requested.sessionId && stored.tenantId === requested.tenantId &&
    stored.supportGrantId === requested.supportGrantId && stored.locationId === requested.locationId &&
    stored.weekStart === requested.weekStart && stored.employeeLocationId === requested.employeeLocationId &&
    JSON.stringify(stored.statuses) === JSON.stringify(requested.statuses) &&
    (requested.limit === null || stored.limit === requested.limit);
}
export function encodeWeeklyWorkforceCursor(
  secret: string,
  scope: WeeklyWorkforceCursorScope,
  state: WeeklyWorkforceCursorState
): string {
  if (scope.limit === null || scope.limit < 1 || scope.limit > 100 || state.v !== 1 ||
      !instant(state.asOf) || !/^[0-9a-f]{64}$/u.test(state.headFence) ||
      !instant(state.after.sortAt) || ![1, 2, 3].includes(state.after.sortKind) ||
      !uuid(state.after.rowId)) {
    throw new TypeError("Weekly workforce cursor state is invalid.");
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", weeklyCursorKey(secret), nonce);
  cipher.setAAD(Buffer.from(WEEKLY_CURSOR_DOMAIN));
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify({ scope, state }), "utf8"),
    cipher.final()
  ]);
  const token = `v1.${nonce.toString("base64url")}.${encrypted.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
  if (token.length > 2500) throw new TypeError("Weekly workforce cursor is too long.");
  return token;
}
export function parseWeeklyWorkforceCursor(
  value: string,
  secret: string,
  scope: WeeklyWorkforceCursorScope,
  now: number = Date.now()
): { readonly scope: WeeklyWorkforceCursorScope; readonly state: WeeklyWorkforceCursorState } | null {
  if (value.length < 1 || value.length > 2500) return null;
  const [v, n, e, t, extra] = value.split(".");
  if (v !== "v1" || !n || !e || !t || extra !== undefined) return null;
  try {
    const nonce = Buffer.from(n, "base64url");
    const encrypted = Buffer.from(e, "base64url");
    const tag = Buffer.from(t, "base64url");
    if (nonce.length !== 12 || tag.length !== 16 || n !== nonce.toString("base64url") ||
        e !== encrypted.toString("base64url") || t !== tag.toString("base64url")) return null;
    const decipher = createDecipheriv("aes-256-gcm", weeklyCursorKey(secret), nonce);
    decipher.setAAD(Buffer.from(WEEKLY_CURSOR_DOMAIN));
    decipher.setAuthTag(tag);
    const decoded = JSON.parse(Buffer.concat([
      decipher.update(encrypted), decipher.final()
    ]).toString("utf8")) as { scope?: unknown; state?: unknown };
    if (decoded.scope === null || typeof decoded.scope !== "object" ||
        decoded.state === null || typeof decoded.state !== "object") return null;
    const storedScope = decoded.scope as WeeklyWorkforceCursorScope;
    const state = decoded.state as WeeklyWorkforceCursorState;
    if (!exactWeeklyScope(storedScope, scope) || storedScope.limit === null || state.v !== 1 ||
        !instant(state.asOf) || !weeklyCursorUnexpired(state.asOf, now) || !/^[0-9a-f]{64}$/u.test(state.headFence) ||
        state.after === null || typeof state.after !== "object" || !instant(state.after.sortAt) ||
        ![1, 2, 3].includes(state.after.sortKind) || !uuid(state.after.rowId)) return null;
    return { scope: storedScope, state };
  } catch {
    return null;
  }
}

export function projectWeeklyWorkforce(
  value: WeeklyWorkforceComparison,
  nextCursor: string | null
) {
  return {
    location: value.location,
    week: value.week,
    as_of: value.as_of,
    scope: value.scope,
    employees: value.employees,
    summary: value.summary,
    items: value.items,
    next_cursor: nextCursor
  } as const;
}

export interface WorkforceCursorScope { readonly family: WorkforceContinuation["family"]; readonly mode: WorkforceContinuation["mode"];
  readonly actorUserId: string; readonly sessionId: string; readonly tenantId: string; readonly supportGrantId: string | null;
  readonly locationId: string | null; readonly limit: number | null; }
const CURSOR_DOMAIN = "bm:workforce-cursor:v1";
function cursorKey(secret: string) { return createHash("sha256").update(CURSOR_DOMAIN).update("\0").update(secret).digest(); }
export function workforceCursorSecret(env: NodeJS.ProcessEnv = process.env) {
  const secret = env.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32) throw new TypeError("Cursor signing secret is unavailable.");
  return secret;
}
export function encodeWorkforceCursor(secret: string, scope: WorkforceCursorScope, continuation: WorkforceContinuation): string {
  if (scope.limit === null || continuation.limit !== scope.limit) throw new TypeError("Workforce cursor limit is invalid.");
  const nonce = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", cursorKey(secret), nonce);
  cipher.setAAD(Buffer.from(CURSOR_DOMAIN));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify({ scope, continuation }), "utf8"), cipher.final()]);
  const token = `v1.${nonce.toString("base64url")}.${encrypted.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
  if (token.length > 2000) throw new TypeError("Workforce cursor is too long.");
  return token;
}
export function parseWorkforceCursor(value: string, secret: string, scope: WorkforceCursorScope): WorkforceContinuation | null {
  if (value.length < 1 || value.length > 2000) return null;
  const [v, n, e, t, extra] = value.split("."); if (v !== "v1" || !n || !e || !t || extra !== undefined) return null;
  try {
    const nonce = Buffer.from(n, "base64url"), encrypted = Buffer.from(e, "base64url"), tag = Buffer.from(t, "base64url");
    if (nonce.length !== 12 || tag.length !== 16 || n !== nonce.toString("base64url") || e !== encrypted.toString("base64url") || t !== tag.toString("base64url")) return null;
    const decipher = createDecipheriv("aes-256-gcm", cursorKey(secret), nonce); decipher.setAAD(Buffer.from(CURSOR_DOMAIN)); decipher.setAuthTag(tag);
    const decoded = JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8")) as { scope?: unknown; continuation?: unknown };
    if (decoded.scope === null || typeof decoded.scope !== "object" || decoded.continuation === null || typeof decoded.continuation !== "object") return null;
    const stored = decoded.scope as WorkforceCursorScope;
    if (stored.family !== scope.family || stored.mode !== scope.mode || stored.actorUserId !== scope.actorUserId ||
      stored.sessionId !== scope.sessionId || stored.tenantId !== scope.tenantId || stored.supportGrantId !== scope.supportGrantId ||
      stored.locationId !== scope.locationId || (scope.limit !== null && stored.limit !== scope.limit)) return null;
    const c = decoded.continuation as WorkforceContinuation;
    return c.v === 1 && c.family === scope.family && c.mode === scope.mode && c.tenant === scope.tenantId &&
      c.location === scope.locationId && c.limit === stored.limit && uuid(c.after) && /^[0-9a-f]{64}$/u.test(c.seal) ? c : null;
  } catch { return null; }
}
