import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";
import { OperationsConflictError } from "./operations.js";

export interface TimekeepingSessionContext {
  readonly sessionId: string;
  readonly supportGrantId?: string;
}

export interface BreakInterval {
  readonly startsAt: string;
  readonly endsAt: string;
}

export interface TimeLogProjection {
  readonly id: string;
  readonly version: number;
  readonly subject_membership_id: string;
  readonly created_at: string;
  readonly location_id: string;
  readonly shift_assignment_id: string | null;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly breaks: readonly { readonly starts_at: string; readonly ends_at: string }[];
  readonly notes?: string;
  readonly planned_start: string | null;
  readonly planned_end: string | null;
  readonly worked_seconds: string;
  readonly flags: readonly ("missing" | "late" | "extra" | "unscheduled")[];
  readonly employee_location_id: string;
  readonly unscheduled_work_id: string | null;
  readonly authorization_basis: "published_assignment" | "temporary_assignment" | "approved_exception";
  readonly worked_minutes_exact: {
    readonly whole_minutes: number;
    readonly remaining_seconds: string;
  };
  readonly editable_until: string;
  readonly original_author_id: string;
}

export interface TimeLogCreateInput extends TimekeepingSessionContext {
  readonly locationId?: string;
  readonly employeeLocationId: string;
  readonly shiftAssignmentId: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly breaks: readonly BreakInterval[];
  readonly notes?: string;
  readonly idempotencyKey: string;
}

export interface TimeLogCorrectionInput extends TimekeepingSessionContext {
  readonly locationId: string;
  readonly timeLogId: string;
  readonly expectedVersion: number;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly breaks: readonly BreakInterval[];
  readonly notes?: string;
  readonly idempotencyKey: string;
}

export interface TimeLogKeyset {
  readonly startsAt: string;
  readonly id: string;
}

export interface TimeLogPage {
  readonly items: readonly TimeLogProjection[];
  readonly nextKey: TimeLogKeyset | null;
}

export interface ListTimeLogsInput extends TimekeepingSessionContext {
  readonly locationId?: string;
  readonly subjectSelf?: boolean;
  readonly after?: TimeLogKeyset;
  readonly limit?: number;
}

export interface MutationReceipt {
  readonly id: string;
  readonly version: number;
  readonly status: "active" | "cancelled" | "accepted";
  readonly request_id: string;
}

export interface UnscheduledWorkProjection {
  readonly id: string;
  readonly version: number;
  readonly subject_membership_id: string;
  readonly location_id: string;
  readonly original_author_id: string;
  readonly created_at: string;
  readonly editable_until: string;
  readonly employee_location_id: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly breaks: readonly { readonly starts_at: string; readonly ends_at: string }[];
  readonly reason: string;
  readonly cancellation_notes: string | null;
  readonly state: "pending" | "approved" | "rejected" | "cancelled";
  readonly reviewed_by: string | null;
  readonly reviewed_at: string | null;
  readonly approved_time_log_id: string | null;
  readonly grants_live_access: false;
}

export interface UnscheduledWorkInput extends TimekeepingSessionContext {
  readonly locationId?: string;
  readonly employeeLocationId: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly breaks: readonly BreakInterval[];
  readonly reason: string;
  readonly idempotencyKey: string;
}

export interface ReviewUnscheduledWorkInput extends TimekeepingSessionContext {
  readonly exceptionId: string;
  readonly expectedVersion: number;
  readonly decision: "approve" | "reject";
  readonly notes?: string;
  readonly idempotencyKey: string;
}

export interface CorrectUnscheduledWorkInput extends TimekeepingSessionContext {
  readonly exceptionId: string;
  readonly expectedVersion: number;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly breaks: readonly BreakInterval[];
  readonly reason: string;
  readonly idempotencyKey: string;
}

export interface CancelUnscheduledWorkInput extends TimekeepingSessionContext {
  readonly exceptionId: string;
  readonly expectedVersion: number;
  readonly notes?: string;
  readonly idempotencyKey: string;
}

export interface UnscheduledWorkKeyset {
  readonly savedAt: string;
  readonly id: string;
}

export interface UnscheduledWorkPage {
  readonly items: readonly UnscheduledWorkProjection[];
  readonly nextKey: UnscheduledWorkKeyset | null;
}

export interface ListUnscheduledWorkInput extends TimekeepingSessionContext {
  readonly subjectSelf?: boolean;
  readonly after?: UnscheduledWorkKeyset;
  readonly limit?: number;
}

export interface RateInput extends TimekeepingSessionContext {
  readonly locationId: string;
  readonly employeeLocationId: string;
  readonly hourlyRate: string;
  readonly currency: string;
  readonly effectiveFrom: string;
  readonly effectiveUntil: string | null;
  /** Historical callers may provide an explicit policy. New V1 callers use the approved system policy. */
  readonly calculationPolicyId?: string;
  readonly idempotencyKey: string;
}

export interface PaydayInput extends TimekeepingSessionContext {
  readonly locationId: string;
  readonly employeeLocationId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly payDate: string;
  readonly workweekPolicyId: string | null;
  readonly scheduleLabel: string;
  readonly idempotencyKey: string;
}

export interface EmployeeLocationProjection {
  readonly id: string;
  readonly tenant_id: string;
  readonly location_id: string;
  readonly subject_membership_id: string;
  readonly version: number;
  readonly status: "active" | "inactive";
  readonly payroll_state: "configuration_required" | "configured" | "inactive";
  readonly employer_workweek_group_id: string | null;
}

export interface OwnEmployeeLocationProjection {
  readonly id: string;
  readonly location_id: string;
  readonly location_name: string;
  readonly timezone: string;
  readonly status: "active" | "inactive";
}

export interface EmployeeLocationPage {
  readonly items: readonly EmployeeLocationProjection[];
  readonly nextKey: { readonly id: string } | null;
}

export interface OwnEmployeeLocationPage {
  readonly items: readonly OwnEmployeeLocationProjection[];
  readonly nextKey: { readonly id: string } | null;
}

export interface CreateEmployeeLocationInput extends TimekeepingSessionContext {
  readonly locationId: string;
  readonly subjectMembershipId: string;
  readonly effectiveFrom: string;
  readonly idempotencyKey: string;
}

export interface UpdateEmployeeLocationInput extends TimekeepingSessionContext {
  readonly locationId: string;
  readonly employeeLocationId: string;
  readonly expectedVersion: number;
  readonly status: "active" | "inactive";
  readonly payrollState: "configuration_required" | "configured" | "inactive";
  readonly employerWorkweekGroupId: string | null;
  readonly idempotencyKey: string;
}

export interface ListEmployeeLocationsInput extends TimekeepingSessionContext {
  readonly locationId?: string;
  readonly subjectSelf?: boolean;
  readonly afterEmployeeLocationId?: string;
  readonly limit?: number;
}

export interface OwnPayPage {
  readonly items: readonly unknown[];
}

export interface TeamPayInput extends TimekeepingSessionContext {
  readonly locationId: string;
  readonly afterEmployeeLocationId?: string;
  readonly limit?: number;
}

/** One employee's estimated pay for the current week at one location (no hourly rates). */
export interface TeamPayItem {
  readonly employee_location_id: string;
  readonly subject_membership_id: string;
  readonly employee_label: string;
  readonly location_id: string;
  readonly period_start: string;
  readonly period_end: string;
  readonly status: "estimated" | "configuration_required";
  readonly payroll_state: string;
  readonly worked_seconds: string;
  readonly earned: { readonly currency: string; readonly minor_units: string } | null;
  readonly paid: { readonly currency: string; readonly minor_units: string };
  readonly due: { readonly currency: string; readonly minor_units: string } | null;
  readonly next_pay_date: string | null;
  readonly pay_schedule_id: string | null;
  readonly pending_exception_count: number;
  readonly calculation_version: string;
  readonly monetary_precision: number;
  readonly monetary_rounding_policy_id: string;
}

export interface TeamPayPage {
  readonly items: readonly TeamPayItem[];
  readonly next_after: string | null;
}

export const weeklyWorkforceStatuses = [
  "upcoming",
  "in_progress",
  "no_submitted_log",
  "recorded",
  "late_start",
  "extra_recorded_time",
  "temporary_coverage",
  "approved_exception",
  "plan_context_changed",
  "pending",
  "approved",
  "rejected",
  "cancelled"
] as const;

export type WeeklyWorkforceStatus = typeof weeklyWorkforceStatuses[number];

export interface WeeklyWorkforceKeyset {
  readonly sortAt: string;
  readonly sortKind: 1 | 2 | 3;
  readonly rowId: string;
}

export interface WeeklyWorkforceComparison {
  readonly location: {
    readonly id: string;
    readonly name: string;
    readonly timezone: string;
  };
  readonly week: {
    readonly start_date: string;
    readonly end_date_exclusive: string;
    readonly starts_at: string;
    readonly ends_at: string;
  };
  readonly as_of: string;
  readonly scope: "self" | "management";
  readonly employees: readonly {
    readonly employee_location_id: string;
    readonly label: string;
    readonly status: "active" | "inactive";
  }[];
  readonly summary: {
    readonly planned_seconds: string;
    readonly recorded_gross_seconds: string;
    readonly break_seconds: string;
    readonly recorded_net_seconds: string;
    readonly gross_variance_seconds: string;
    readonly net_variance_seconds: string;
    readonly row_count: number;
    readonly complete: true;
    readonly attendance_claim: false;
  };
  readonly items: readonly Record<string, unknown>[];
  /** Internal snapshot binding; the route encrypts it into next_cursor. */
  readonly head_fence: string;
  readonly next_key: {
    readonly sort_at: string;
    readonly sort_kind: 1 | 2 | 3;
    readonly row_id: string;
  } | null;
}

export interface WeeklyWorkforceComparisonInput extends TimekeepingSessionContext {
  readonly locationId: string;
  readonly weekStart: string;
  readonly subjectSelf: boolean;
  readonly employeeLocationId?: string;
  readonly statuses?: readonly WeeklyWorkforceStatus[];
  readonly snapshot?: {
    readonly asOf: string;
    readonly headFence: string;
  };
  readonly after?: WeeklyWorkforceKeyset;
  readonly limit?: number;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(Z|([+-])(\d{2}):(\d{2}))$/u;
const datePattern = /^\d{4}-\d{2}-\d{2}$/u;
const quantityPattern = /^(0|[1-9][0-9]{0,13})(\.[0-9]{1,6})?$/u;

function assertUuid(value: string, field: string): void {
  if (!uuidPattern.test(value)) throw new TypeError(`${field} must be a UUID.`);
}

function assertInstant(value: string, field: string): void {
  const match = instantPattern.exec(value);
  if (match === null || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`${field} must be an RFC 3339 instant with an explicit offset.`);
  }
  if (match[1] !== "Z") {
    const hours = Number(match[3]);
    const minutes = Number(match[4]);
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) {
      throw new TypeError(`${field} UTC offset is outside the RFC 3339 range.`);
    }
  }
}

function sourceUtcOffsetMinutes(value: string): number {
  const match = instantPattern.exec(value);
  assertInstant(value, "instant");
  if (match?.[1] === "Z") return 0;
  const magnitude = Number(match?.[3]) * 60 + Number(match?.[4]);
  return match?.[2] === "-" ? -magnitude : magnitude;
}

function assertDate(value: string, field: string): void {
  if (!datePattern.test(value)) throw new TypeError(`${field} must be YYYY-MM-DD.`);
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (parsed.toISOString().slice(0, 10) !== value) throw new TypeError(`${field} is invalid.`);
}

function assertIdempotencyKey(value: string): void {
  if (value.trim().length === 0 || value.length > 200) {
    throw new TypeError("idempotencyKey must contain 1 to 200 characters.");
  }
}

function assertPositiveVersion(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${field} must be a positive integer.`);
}

function normalizeBreaks(breaks: readonly BreakInterval[], startsAt: string, endsAt: string): readonly BreakInterval[] {
  if (breaks.length > 30) throw new TypeError("breaks must contain at most 30 intervals.");
  const startMs = Date.parse(startsAt);
  const endMs = Date.parse(endsAt);
  if (!(endMs > startMs)) throw new TypeError("endsAt must be after startsAt.");
  let priorEnd = startMs;
  return breaks.map((item, index) => {
    assertInstant(item.startsAt, `breaks[${index}].startsAt`);
    assertInstant(item.endsAt, `breaks[${index}].endsAt`);
    const breakStart = Date.parse(item.startsAt);
    const breakEnd = Date.parse(item.endsAt);
    if (!(breakEnd > breakStart) || breakStart < startMs || breakEnd > endMs || breakStart < priorEnd) {
      throw new TypeError("breaks must be ordered, non-overlapping, and inside the work interval.");
    }
    priorEnd = breakEnd;
    return item;
  });
}

function breaksJson(breaks: readonly BreakInterval[]): string {
  return JSON.stringify(breaks.map((item) => ({ starts_at: item.startsAt, ends_at: item.endsAt })));
}

function assertContext(input: TimekeepingSessionContext): void {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
}

async function selectJson<T>(client: TenantClient, statement: string, parameters: readonly unknown[]): Promise<T> {
  try {
    const result = await client.query<{ result: T }>(statement, [...parameters]);
    const value = result.rows[0]?.result;
    if (value === undefined) throw new Error("Timekeeping database capability returned no result.");
    return value;
  } catch (error) {
    throw classifyTimekeepingError(error) ?? error;
  }
}

export class TimekeepingAuthorizationError extends Error {
  readonly code = "FORBIDDEN";

  constructor() {
    super("Timekeeping access is not authorized.");
    this.name = "TimekeepingAuthorizationError";
  }
}

/** Translate only structured capability outcomes; never inspect PostgreSQL message text. */
export function classifyTimekeepingError(error: unknown): Error | undefined {
  const conflict = classifyTimekeepingConflict(error);
  if (conflict !== undefined) return conflict;
  if (error !== null && typeof error === "object" && "code" in error && error.code === "BM403") {
    return new TimekeepingAuthorizationError();
  }
  return undefined;
}

function classifyTimekeepingConflict(error: unknown): OperationsConflictError | undefined {
  if (error !== null && typeof error === "object" && "code" in error && "constraint" in error &&
      error.code === "BM409" && (
        error.constraint === "timekeeping_current_head_state_conflict" ||
        error.constraint === "timekeeping_rate_overlap" ||
        error.constraint === "timekeeping_continuation_conflict" ||
        error.constraint === "weekly_workforce_snapshot_conflict"
      )) {
    return new OperationsConflictError("STATE_CONFLICT");
  }
  if (error !== null && typeof error === "object" && "code" in error && "constraint" in error &&
      error.code === "BM409" && error.constraint === "operations_idempotency_conflict") {
    return new OperationsConflictError("IDEMPOTENCY_CONFLICT");
  }
  return undefined;
}

function validateTimeLogCreate(input: TimeLogCreateInput): readonly BreakInterval[] {
  assertContext(input);
  if (input.locationId !== undefined) assertUuid(input.locationId, "locationId");
  assertUuid(input.employeeLocationId, "employeeLocationId");
  assertUuid(input.shiftAssignmentId, "shiftAssignmentId");
  assertInstant(input.startsAt, "startsAt");
  assertInstant(input.endsAt, "endsAt");
  if (input.notes !== undefined && input.notes.length > 4000) throw new TypeError("notes exceeds 4000 characters.");
  assertIdempotencyKey(input.idempotencyKey);
  return normalizeBreaks(input.breaks, input.startsAt, input.endsAt);
}

export function createTimeLog(pool: DatabasePool, input: TimeLogCreateInput): Promise<TimeLogProjection> {
  const normalizedBreaks = validateTimeLogCreate(input);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    `SELECT bm.create_time_log(
       $1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8::smallint,$9::jsonb,$10,$11
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId ?? null, input.employeeLocationId,
      input.shiftAssignmentId, input.startsAt, input.endsAt, sourceUtcOffsetMinutes(input.startsAt),
      breaksJson(normalizedBreaks), input.notes ?? "", input.idempotencyKey]
  ));
}

export function correctTimeLog(pool: DatabasePool, input: TimeLogCorrectionInput): Promise<MutationReceipt> {
  assertContext(input);
  assertUuid(input.locationId, "locationId");
  assertUuid(input.timeLogId, "timeLogId");
  assertPositiveVersion(input.expectedVersion, "expectedVersion");
  assertInstant(input.startsAt, "startsAt");
  assertInstant(input.endsAt, "endsAt");
  if (input.notes !== undefined && input.notes.length > 4000) throw new TypeError("notes exceeds 4000 characters.");
  assertIdempotencyKey(input.idempotencyKey);
  const normalizedBreaks = normalizeBreaks(input.breaks, input.startsAt, input.endsAt);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    `SELECT bm.correct_time_log(
       $1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8::smallint,$9::jsonb,$10,$11
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.timeLogId,
      input.expectedVersion, input.startsAt, input.endsAt, sourceUtcOffsetMinutes(input.startsAt),
      breaksJson(normalizedBreaks), input.notes ?? "", input.idempotencyKey]
  ));
}

export function listTimeLogs(pool: DatabasePool, input: ListTimeLogsInput): Promise<TimeLogPage | null> {
  assertContext(input);
  if (input.locationId !== undefined) assertUuid(input.locationId, "locationId");
  if (input.after !== undefined) {
    assertInstant(input.after.startsAt, "after.startsAt");
    assertUuid(input.after.id, "after.id");
  }
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be 1 through 100.");
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.list_time_logs($1,$2,$3,$4,$5::timestamptz,$6,$7) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.locationId ?? null,
      input.subjectSelf ?? false, input.after?.startsAt ?? null, input.after?.id ?? null, limit]
  ));
}

export function submitUnscheduledWork(
  pool: DatabasePool,
  input: UnscheduledWorkInput
): Promise<UnscheduledWorkProjection> {
  assertContext(input);
  if (input.locationId !== undefined) assertUuid(input.locationId, "locationId");
  assertUuid(input.employeeLocationId, "employeeLocationId");
  assertInstant(input.startsAt, "startsAt");
  assertInstant(input.endsAt, "endsAt");
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 4000) throw new TypeError("reason must contain 1 to 4000 characters.");
  assertIdempotencyKey(input.idempotencyKey);
  const normalizedBreaks = normalizeBreaks(input.breaks, input.startsAt, input.endsAt);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    `SELECT bm.submit_unscheduled_work(
       $1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7::smallint,$8::jsonb,$9,$10
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId ?? null, input.employeeLocationId,
      input.startsAt, input.endsAt, sourceUtcOffsetMinutes(input.startsAt),
      breaksJson(normalizedBreaks), reason, input.idempotencyKey]
  ));
}

export function reviewUnscheduledWork(
  pool: DatabasePool,
  input: ReviewUnscheduledWorkInput
): Promise<UnscheduledWorkProjection> {
  assertContext(input);
  assertUuid(input.exceptionId, "exceptionId");
  assertPositiveVersion(input.expectedVersion, "expectedVersion");
  assertIdempotencyKey(input.idempotencyKey);
  if (input.notes !== undefined && input.notes.length > 4000) throw new TypeError("notes exceeds 4000 characters.");
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.review_unscheduled_work($1,$2,$3,$4,$5,$6,$7) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.exceptionId, input.expectedVersion,
      input.decision, input.notes ?? "", input.idempotencyKey]
  ));
}

export function correctUnscheduledWork(
  pool: DatabasePool,
  input: CorrectUnscheduledWorkInput
): Promise<UnscheduledWorkProjection> {
  assertContext(input);
  assertUuid(input.exceptionId, "exceptionId");
  assertPositiveVersion(input.expectedVersion, "expectedVersion");
  assertInstant(input.startsAt, "startsAt");
  assertInstant(input.endsAt, "endsAt");
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 4000) throw new TypeError("reason must contain 1 to 4000 characters.");
  assertIdempotencyKey(input.idempotencyKey);
  const normalizedBreaks = normalizeBreaks(input.breaks, input.startsAt, input.endsAt);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    `SELECT bm.correct_unscheduled_work(
       $1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7::smallint,$8::jsonb,$9,$10
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.exceptionId, input.expectedVersion,
      input.startsAt, input.endsAt, sourceUtcOffsetMinutes(input.startsAt),
      breaksJson(normalizedBreaks), reason, input.idempotencyKey]
  ));
}

export function cancelUnscheduledWork(
  pool: DatabasePool,
  input: CancelUnscheduledWorkInput
): Promise<MutationReceipt> {
  assertContext(input);
  assertUuid(input.exceptionId, "exceptionId");
  assertPositiveVersion(input.expectedVersion, "expectedVersion");
  if (input.notes !== undefined && input.notes.length > 4000) throw new TypeError("notes exceeds 4000 characters.");
  assertIdempotencyKey(input.idempotencyKey);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.cancel_unscheduled_work($1,$2,$3,$4,$5,$6) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.exceptionId, input.expectedVersion,
      input.notes ?? "", input.idempotencyKey]
  ));
}

export function listUnscheduledWork(
  pool: DatabasePool,
  input: ListUnscheduledWorkInput
): Promise<UnscheduledWorkPage> {
  assertContext(input);
  if (input.after !== undefined) {
    assertInstant(input.after.savedAt, "after.savedAt");
    assertUuid(input.after.id, "after.id");
  }
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be 1 through 100.");
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.list_unscheduled_work($1,$2,$3,$4::timestamptz,$5,$6) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.subjectSelf ?? false,
      input.after?.savedAt ?? null, input.after?.id ?? null, limit]
  ));
}

export function setEffectiveRate(pool: DatabasePool, input: RateInput): Promise<MutationReceipt> {
  assertContext(input);
  assertUuid(input.locationId, "locationId");
  assertUuid(input.employeeLocationId, "employeeLocationId");
  if (!quantityPattern.test(input.hourlyRate)) throw new TypeError("hourlyRate must be an exact quantity string.");
  if (!/^[A-Z]{3}$/u.test(input.currency)) throw new TypeError("currency must be ISO-style uppercase text.");
  assertInstant(input.effectiveFrom, "effectiveFrom");
  if (input.effectiveUntil !== null) assertInstant(input.effectiveUntil, "effectiveUntil");
  if (input.calculationPolicyId !== undefined) assertUuid(input.calculationPolicyId, "calculationPolicyId");
  assertIdempotencyKey(input.idempotencyKey);
  return withApplicationTransaction(pool, (client) => input.calculationPolicyId === undefined
    ? selectJson(client, `SELECT bm.set_employee_location_rate_v1(
       $1,$2,$3,$4,$5,$6,$7::timestamptz,$8::timestamptz,$9) AS result`,
      [input.sessionId,input.supportGrantId??null,input.locationId,input.employeeLocationId,
        input.hourlyRate,input.currency,input.effectiveFrom,input.effectiveUntil,input.idempotencyKey])
    : selectJson(client, `SELECT bm.set_employee_location_rate(
       $1,$2,$3,$4,$5,$6,$7::timestamptz,$8::timestamptz,$9,$10) AS result`,
      [input.sessionId,input.supportGrantId??null,input.locationId,input.employeeLocationId,
        input.hourlyRate,input.currency,input.effectiveFrom,input.effectiveUntil,
        input.calculationPolicyId,input.idempotencyKey]));
}

export function setPayday(pool: DatabasePool, input: PaydayInput): Promise<MutationReceipt> {
  assertContext(input);
  assertUuid(input.locationId, "locationId");
  assertUuid(input.employeeLocationId, "employeeLocationId");
  assertDate(input.periodStart, "periodStart");
  assertDate(input.periodEnd, "periodEnd");
  assertDate(input.payDate, "payDate");
  if (input.workweekPolicyId !== null) assertUuid(input.workweekPolicyId, "workweekPolicyId");
  if (input.scheduleLabel.trim().length === 0 || input.scheduleLabel.trim().length > 200) {
    throw new TypeError("scheduleLabel must contain 1 to 200 characters.");
  }
  assertIdempotencyKey(input.idempotencyKey);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.set_employee_location_payday($1,$2,$3,$4,$5::date,$6::date,$7::date,$8,$9,$10) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.employeeLocationId,
      input.periodStart, input.periodEnd, input.payDate, input.workweekPolicyId,
      input.scheduleLabel.trim(), input.idempotencyKey]
  ));
}

export function createEmployeeLocation(
  pool: DatabasePool,
  input: CreateEmployeeLocationInput
): Promise<EmployeeLocationProjection> {
  assertContext(input);
  assertUuid(input.locationId, "locationId");
  assertUuid(input.subjectMembershipId, "subjectMembershipId");
  assertDate(input.effectiveFrom, "effectiveFrom");
  assertIdempotencyKey(input.idempotencyKey);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.create_employee_location($1,$2,$3,$4,$5::date,$6) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.subjectMembershipId,
      input.effectiveFrom, input.idempotencyKey]
  ));
}

export function updateEmployeeLocation(
  pool: DatabasePool,
  input: UpdateEmployeeLocationInput
): Promise<EmployeeLocationProjection> {
  assertContext(input);
  assertUuid(input.locationId, "locationId");
  assertUuid(input.employeeLocationId, "employeeLocationId");
  assertPositiveVersion(input.expectedVersion, "expectedVersion");
  if (input.employerWorkweekGroupId !== null) assertUuid(input.employerWorkweekGroupId, "employerWorkweekGroupId");
  assertIdempotencyKey(input.idempotencyKey);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.update_employee_location($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.employeeLocationId,
      input.expectedVersion, input.status, input.payrollState, input.employerWorkweekGroupId,
      input.idempotencyKey]
  ));
}

export function listEmployeeLocations(
  pool: DatabasePool,
  input: ListEmployeeLocationsInput & { readonly subjectSelf?: false }
): Promise<EmployeeLocationPage>;
export function listEmployeeLocations(
  pool: DatabasePool,
  input: ListEmployeeLocationsInput & { readonly subjectSelf: true }
): Promise<OwnEmployeeLocationPage>;
export function listEmployeeLocations(
  pool: DatabasePool,
  input: ListEmployeeLocationsInput
): Promise<EmployeeLocationPage | OwnEmployeeLocationPage> {
  assertContext(input);
  if (input.locationId !== undefined) assertUuid(input.locationId, "locationId");
  if (input.afterEmployeeLocationId !== undefined) assertUuid(input.afterEmployeeLocationId, "afterEmployeeLocationId");
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be 1 through 100.");
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.list_employee_locations($1,$2,$3,$4,$5,$6) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.locationId ?? null,
      input.subjectSelf ?? false, input.afterEmployeeLocationId ?? null, limit]
  ));
}

export function getOwnPay(
  pool: DatabasePool,
  input: { readonly sessionId: string; readonly afterEmployeeLocationId?: string; readonly limit?: number }
): Promise<OwnPayPage> {
  assertUuid(input.sessionId, "sessionId");
  if (input.afterEmployeeLocationId !== undefined) assertUuid(input.afterEmployeeLocationId, "afterEmployeeLocationId");
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be 1 through 100.");
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.get_own_pay($1,$2,$3) AS result",
    [input.sessionId, input.afterEmployeeLocationId ?? null, limit]
  ));
}

/** Team pay for one location; null when the location is missing or the caller lacks Payroll view there. */
export function listTeamPay(pool: DatabasePool, input: TeamPayInput): Promise<TeamPayPage | null> {
  assertContext(input);
  assertUuid(input.locationId, "locationId");
  if (input.afterEmployeeLocationId !== undefined) assertUuid(input.afterEmployeeLocationId, "afterEmployeeLocationId");
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be 1 through 100.");
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.list_team_pay($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.afterEmployeeLocationId ?? null, limit]
  ));
}

export function getWeeklyWorkforceComparison(
  pool: DatabasePool,
  input: WeeklyWorkforceComparisonInput
): Promise<WeeklyWorkforceComparison | null> {
  assertContext(input);
  assertUuid(input.locationId, "locationId");
  assertDate(input.weekStart, "weekStart");
  const parsedWeek = new Date(`${input.weekStart}T00:00:00.000Z`);
  if (parsedWeek.getUTCDay() !== 1) throw new TypeError("weekStart must be a Monday.");
  if (input.employeeLocationId !== undefined) {
    assertUuid(input.employeeLocationId, "employeeLocationId");
  }
  const statuses = input.statuses ?? [];
  if (new Set(statuses).size !== statuses.length ||
      statuses.some((status) => !weeklyWorkforceStatuses.includes(status))) {
    throw new TypeError("statuses contains an unsupported or duplicate value.");
  }
  if (input.snapshot !== undefined) {
    assertInstant(input.snapshot.asOf, "snapshot.asOf");
    if (!/^[0-9a-f]{64}$/u.test(input.snapshot.headFence)) {
      throw new TypeError("snapshot.headFence is invalid.");
    }
  }
  if (input.after !== undefined) {
    assertInstant(input.after.sortAt, "after.sortAt");
    assertUuid(input.after.rowId, "after.rowId");
    if (![1, 2, 3].includes(input.after.sortKind)) {
      throw new TypeError("after.sortKind is invalid.");
    }
  }
  if ((input.snapshot === undefined) !== (input.after === undefined)) {
    throw new TypeError("snapshot and after must be supplied together.");
  }
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError("limit must be 1 through 100.");
  }
  return withApplicationTransaction(pool, (client) => selectJson(client,
    `SELECT bm.get_weekly_workforce_comparison(
       $1,$2,$3,$4::date,$5,$6,$7::text[],$8::timestamptz,$9,
       $10::timestamptz,$11::smallint,$12,$13
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.weekStart,
      input.subjectSelf, input.employeeLocationId ?? null, [...statuses],
      input.snapshot?.asOf ?? null, input.snapshot?.headFence ?? null,
      input.after?.sortAt ?? null, input.after?.sortKind ?? null,
      input.after?.rowId ?? null, limit]
  ));
}
