import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";
import { classifyTimekeepingError } from "./timekeeping.js";
import type {
  BreakInterval, CancelUnscheduledWorkInput, CorrectUnscheduledWorkInput,
  EmployeeLocationProjection, MutationReceipt, OwnEmployeeLocationProjection,
  TimeLogCreateInput, TimeLogProjection, UnscheduledWorkInput,
  UnscheduledWorkProjection
} from "./timekeeping.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u;

function id(value: string, name: string): void {
  if (typeof value !== "string" || !uuid.test(value)) throw new TypeError(`${name} must be a UUID.`);
}
function timestamp(value: string, name: string): void {
  if (typeof value !== "string" || !instant.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`${name} must be an RFC 3339 instant.`);
  }
}
function version(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError("expectedVersion must be positive.");
}
function key(value: string): void {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 200) {
    throw new TypeError("idempotencyKey must contain 1 to 200 characters.");
  }
}
function intervals(input: { startsAt: string; endsAt: string; breaks: readonly BreakInterval[] }): string {
  timestamp(input.startsAt, "startsAt");
  timestamp(input.endsAt, "endsAt");
  const start = Date.parse(input.startsAt);
  const end = Date.parse(input.endsAt);
  if (!(end > start) || !Array.isArray(input.breaks) || input.breaks.length > 30) {
    throw new TypeError("Work interval or breaks are invalid.");
  }
  let prior = start;
  return JSON.stringify(input.breaks.map((item) => {
    timestamp(item.startsAt, "break.startsAt");
    timestamp(item.endsAt, "break.endsAt");
    const from = Date.parse(item.startsAt);
    const through = Date.parse(item.endsAt);
    if (!(through > from) || from < prior || through > end) {
      throw new TypeError("Breaks must be ordered and inside the work interval.");
    }
    prior = through;
    return { starts_at: item.startsAt, ends_at: item.endsAt };
  }));
}
function offsetMinutes(value: string): number {
  const match = /(Z|([+-])(\d{2}):(\d{2}))$/u.exec(value);
  if (match?.[1] === "Z") return 0;
  const hours = Number(match?.[3]);
  const minutes = Number(match?.[4]);
  if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) {
    throw new TypeError("UTC offset is outside the RFC 3339 range.");
  }
  return (match?.[2] === "-" ? -1 : 1) * (hours * 60 + minutes);
}
function notes(value: string | undefined): string {
  if (value !== undefined && (typeof value !== "string" || value.length > 4000)) {
    throw new TypeError("notes exceeds 4000 characters.");
  }
  return value ?? "";
}
function reason(value: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > 4000) {
    throw new TypeError("reason must contain 1 to 4000 characters.");
  }
  return value.trim();
}
async function queryJson<T>(client: TenantClient, sql: string, values: readonly unknown[]): Promise<T> {
  try {
    const result = await client.query<{ result: T }>(sql, [...values]);
    if (result.rows.length !== 1 || result.rows[0] === undefined) {
      throw new Error("Timekeeping bridge returned no row.");
    }
    return result.rows[0].result;
  } catch (error) {
    throw classifyTimekeepingError(error) ?? error;
  }
}

export type PersonalTimeLogCreateInput = Omit<TimeLogCreateInput, "locationId" | "supportGrantId">;
export interface PersonalTimeLogCorrectionInput {
  readonly sessionId: string;
  readonly timeLogId: string;
  readonly expectedVersion: number;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly breaks: readonly BreakInterval[];
  readonly notes?: string;
  readonly idempotencyKey: string;
}
export type PersonalUnscheduledWorkInput = Omit<UnscheduledWorkInput, "locationId" | "supportGrantId">;
export type PersonalUnscheduledCorrectionInput = Omit<CorrectUnscheduledWorkInput, "supportGrantId">;
export type PersonalUnscheduledCancellationInput = Omit<CancelUnscheduledWorkInput, "supportGrantId">;

export function createOwnTimeLog(pool: DatabasePool, input: PersonalTimeLogCreateInput): Promise<TimeLogProjection> {
  id(input.sessionId, "sessionId"); id(input.employeeLocationId, "employeeLocationId");
  id(input.shiftAssignmentId, "shiftAssignmentId"); key(input.idempotencyKey);
  const breaks = intervals(input);
  return withApplicationTransaction(pool, (client) => queryJson(client,
    "SELECT bm.create_own_time_log($1,$2,$3,$4::timestamptz,$5::timestamptz,$6::smallint,$7::jsonb,$8,$9) AS result",
    [input.sessionId,input.employeeLocationId,input.shiftAssignmentId,input.startsAt,input.endsAt,
      offsetMinutes(input.startsAt),breaks,notes(input.notes),input.idempotencyKey]));
}

export function correctOwnTimeLog(pool: DatabasePool, input: PersonalTimeLogCorrectionInput): Promise<MutationReceipt> {
  id(input.sessionId,"sessionId"); id(input.timeLogId,"timeLogId");
  version(input.expectedVersion); key(input.idempotencyKey);
  const breaks = intervals(input);
  return withApplicationTransaction(pool, (client) => queryJson(client,
    "SELECT bm.correct_own_time_log($1,$2,$3,$4::timestamptz,$5::timestamptz,$6::smallint,$7::jsonb,$8,$9) AS result",
    [input.sessionId,input.timeLogId,input.expectedVersion,input.startsAt,input.endsAt,
      offsetMinutes(input.startsAt),breaks,notes(input.notes),input.idempotencyKey]));
}

export function submitOwnUnscheduledWork(pool: DatabasePool, input: PersonalUnscheduledWorkInput): Promise<UnscheduledWorkProjection> {
  id(input.sessionId,"sessionId"); id(input.employeeLocationId,"employeeLocationId");
  key(input.idempotencyKey); const breaks = intervals(input);
  return withApplicationTransaction(pool, (client) => queryJson(client,
    "SELECT bm.submit_own_unscheduled_work($1,$2,$3::timestamptz,$4::timestamptz,$5::smallint,$6::jsonb,$7,$8) AS result",
    [input.sessionId,input.employeeLocationId,input.startsAt,input.endsAt,
      offsetMinutes(input.startsAt),breaks,reason(input.reason),input.idempotencyKey]));
}

export function correctOwnUnscheduledWork(pool: DatabasePool, input: PersonalUnscheduledCorrectionInput): Promise<UnscheduledWorkProjection> {
  id(input.sessionId,"sessionId"); id(input.exceptionId,"exceptionId");
  version(input.expectedVersion); key(input.idempotencyKey); const breaks = intervals(input);
  return withApplicationTransaction(pool, (client) => queryJson(client,
    "SELECT bm.correct_own_unscheduled_work($1,$2,$3,$4::timestamptz,$5::timestamptz,$6::smallint,$7::jsonb,$8,$9) AS result",
    [input.sessionId,input.exceptionId,input.expectedVersion,input.startsAt,input.endsAt,
      offsetMinutes(input.startsAt),breaks,reason(input.reason),input.idempotencyKey]));
}

export function cancelOwnUnscheduledWork(pool: DatabasePool, input: PersonalUnscheduledCancellationInput): Promise<MutationReceipt> {
  id(input.sessionId,"sessionId"); id(input.exceptionId,"exceptionId");
  version(input.expectedVersion); key(input.idempotencyKey);
  return withApplicationTransaction(pool, (client) => queryJson(client,
    "SELECT bm.cancel_own_unscheduled_work($1,$2,$3,$4,$5) AS result",
    [input.sessionId,input.exceptionId,input.expectedVersion,notes(input.notes),input.idempotencyKey]));
}

export interface UnscheduledDetailInput {
  readonly sessionId: string;
  readonly supportGrantId?: string;
  readonly exceptionId: string;
}
export function getOwnUnscheduledWork(pool: DatabasePool, input: Omit<UnscheduledDetailInput,"supportGrantId">): Promise<UnscheduledWorkProjection | null> {
  id(input.sessionId,"sessionId"); id(input.exceptionId,"exceptionId");
  return withApplicationTransaction(pool, (client) => queryJson(client,
    "SELECT bm.get_unscheduled_work_detail($1,NULL,$2,true) AS result",
    [input.sessionId,input.exceptionId]));
}
export function getReviewableUnscheduledWork(pool: DatabasePool, input: UnscheduledDetailInput): Promise<UnscheduledWorkProjection | null> {
  id(input.sessionId,"sessionId"); id(input.exceptionId,"exceptionId");
  if (input.supportGrantId !== undefined) id(input.supportGrantId,"supportGrantId");
  return withApplicationTransaction(pool, (client) => queryJson(client,
    "SELECT bm.get_unscheduled_work_detail($1,$2,$3,false) AS result",
    [input.sessionId,input.supportGrantId ?? null,input.exceptionId]));
}

/** Internal only: the application signs and encodes this object as the public cursor. */
export interface WorkforceContinuation {
  readonly v: 1;
  readonly family: "time_logs" | "unscheduled_work" | "employee_locations";
  readonly mode: "self" | "location" | "reviewable";
  readonly tenant: string;
  readonly principal: string;
  readonly location: string | null;
  readonly scope: string;
  readonly fence: string;
  readonly limit: number;
  readonly after: string;
  readonly seal: string;
}
export interface WorkforcePage<T> {
  readonly items: readonly T[];
  readonly continuation: WorkforceContinuation | null;
}
export interface WorkforceListInput {
  readonly sessionId: string;
  readonly supportGrantId?: string;
  readonly continuation?: WorkforceContinuation;
  readonly limit?: number;
}
export type PersonalWorkforceListInput = Omit<WorkforceListInput,"supportGrantId">;
export interface LocationWorkforceListInput extends WorkforceListInput {
  readonly locationId: string;
}
function pageArgs(input: WorkforceListInput): readonly [number, string | null] {
  id(input.sessionId,"sessionId");
  if (input.supportGrantId !== undefined) id(input.supportGrantId,"supportGrantId");
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be 1 through 100.");
  if (input.continuation !== undefined) {
    const c = input.continuation;
    if (c === null || typeof c !== "object" || c.v !== 1 ||
        !uuid.test(c.after) || typeof c.seal !== "string" || !/^[0-9a-f]{64}$/u.test(c.seal)) {
      throw new TypeError("continuation is malformed.");
    }
  }
  return [limit,input.continuation === undefined ? null : JSON.stringify(input.continuation)];
}
export function listOwnTimeLogs(pool: DatabasePool, input: PersonalWorkforceListInput): Promise<WorkforcePage<TimeLogProjection>> {
  const [limit,cursor] = pageArgs(input);
  return withApplicationTransaction(pool, (client) => queryJson(client,
    "SELECT bm.list_time_logs_bridge($1,NULL,NULL,true,$2::jsonb,$3) AS result",
    [input.sessionId,cursor,limit]));
}
export function listLocationTimeLogsBridge(pool: DatabasePool, input: LocationWorkforceListInput): Promise<WorkforcePage<TimeLogProjection> | null> {
  id(input.locationId,"locationId"); const [limit,cursor] = pageArgs(input);
  return withApplicationTransaction(pool, (client) => queryJson(client,
    "SELECT bm.list_time_logs_bridge($1,$2,$3,false,$4::jsonb,$5) AS result",
    [input.sessionId,input.supportGrantId ?? null,input.locationId,cursor,limit]));
}
export function listOwnUnscheduledWork(pool: DatabasePool, input: PersonalWorkforceListInput): Promise<WorkforcePage<UnscheduledWorkProjection>> {
  const [limit,cursor] = pageArgs(input);
  return withApplicationTransaction(pool, (client) => queryJson(client,
    "SELECT bm.list_unscheduled_work_bridge($1,NULL,true,$2::jsonb,$3) AS result",
    [input.sessionId,cursor,limit]));
}
export function listReviewableUnscheduledWork(pool: DatabasePool, input: WorkforceListInput): Promise<WorkforcePage<UnscheduledWorkProjection>> {
  const [limit,cursor] = pageArgs(input);
  return withApplicationTransaction(pool, (client) => queryJson(client,
    "SELECT bm.list_unscheduled_work_bridge($1,$2,false,$3::jsonb,$4) AS result",
    [input.sessionId,input.supportGrantId ?? null,cursor,limit]));
}
export function listOwnEmployeeLocationsBridge(pool: DatabasePool, input: PersonalWorkforceListInput): Promise<WorkforcePage<OwnEmployeeLocationProjection>> {
  const [limit,cursor] = pageArgs(input);
  return withApplicationTransaction(pool, async (client) => {
    const page = await queryJson<WorkforcePage<OwnEmployeeLocationProjection>>(client,
      "SELECT bm.list_employee_locations_bridge($1,NULL,NULL,true,$2::jsonb,$3) AS result",
      [input.sessionId,cursor,limit]);
    // One row per place (owner, 15 Nov 2026): an ended duplicate work record is not a second place.
    const kept = page.items.filter((item) => item.status === "active" || !page.items.some((other) => other.location_id === item.location_id && other.status === "active"));
    return { ...page, items: kept.filter((item, index) => kept.findIndex((other) => other.location_id === item.location_id) === index) };
  });
}
export function listLocationEmployeeLocationsBridge(pool: DatabasePool, input: LocationWorkforceListInput): Promise<WorkforcePage<EmployeeLocationProjection> | null> {
  id(input.locationId,"locationId"); const [limit,cursor] = pageArgs(input);
  return withApplicationTransaction(pool, (client) => queryJson(client,
    "SELECT bm.list_employee_locations_bridge($1,$2,$3,false,$4::jsonb,$5) AS result",
    [input.sessionId,input.supportGrantId ?? null,input.locationId,cursor,limit]));
}
