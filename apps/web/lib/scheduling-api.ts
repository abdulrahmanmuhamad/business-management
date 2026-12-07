import { randomUUID } from "node:crypto";
import { databaseErrorCode, type AuthenticatedPolicyContext, type ScheduleSessionContext } from "@bm/database";
import { SchedulingNotFoundError, SchedulingStateConflictError } from "./scheduling";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const LOCAL_TIME = /^([01]\d|2[0-3]):[0-5]\d$/u;

export interface ShiftTemplateBody {
  readonly name: string;
  readonly local_start: string;
  readonly local_end: string;
  readonly end_day_offset: 0 | 1;
  readonly grace_before_minutes: number;
  readonly grace_after_minutes: number;
}

export interface ScheduleDraftBody {
  readonly from_date: string;
  readonly through_date: string;
  readonly timezone: string;
  readonly assignments: readonly {
    readonly subject_membership_id: string;
    readonly shift_template_id: string;
    readonly weekdays: readonly number[];
  }[];
}

export interface PublishScheduleBody {
  readonly expected_version: number;
  readonly review_receipt_id: string | null;
}

export interface ScheduleOverrideBody {
  readonly expected_version: number;
  readonly assignment_id: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly subject_membership_id: string;
  readonly notes?: string;
}

const COVERAGE_ACTIONS = [
  "view", "create", "edit", "cancel", "approve", "export", "settings"
] as const;

export type CoverageAction = typeof COVERAGE_ACTIONS[number];

export interface CoverageGrantBody {
  readonly subject_membership_id: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly actions: readonly CoverageAction[];
  readonly fields: readonly string[];
  readonly notes?: string;
}

export interface CoverageRevokeBody {
  readonly expected_version: number;
  readonly notes?: string;
}

function strictObject(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  return Object.keys(object).every((key) => keys.includes(key)) ? object : null;
}

function positiveVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1;
}

function uuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function finiteDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  if (year === undefined || month === undefined || day === undefined || year < 1) return false;
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  parsed.setUTCHours(0, 0, 0, 0);
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

export function parseShiftTemplateBody(value: unknown): ShiftTemplateBody | null {
  const body = strictObject(value, [
    "name", "local_start", "local_end", "end_day_offset", "grace_before_minutes", "grace_after_minutes"
  ]);
  if (body === null || typeof body.name !== "string" || body.name.length < 1 || body.name.length > 100 ||
      typeof body.local_start !== "string" || !LOCAL_TIME.test(body.local_start) ||
      typeof body.local_end !== "string" || !LOCAL_TIME.test(body.local_end) ||
      (body.end_day_offset !== 0 && body.end_day_offset !== 1) ||
      !Number.isSafeInteger(body.grace_before_minutes) || Number(body.grace_before_minutes) < 0 ||
      Number(body.grace_before_minutes) > 240 || !Number.isSafeInteger(body.grace_after_minutes) ||
      Number(body.grace_after_minutes) < 0 || Number(body.grace_after_minutes) > 240) return null;
  return body as unknown as ShiftTemplateBody;
}

export function parseScheduleDraftBody(value: unknown): ScheduleDraftBody | null {
  const body = strictObject(value, ["from_date", "through_date", "timezone", "assignments"]);
  if (body === null || !finiteDate(body.from_date) || !finiteDate(body.through_date) ||
      body.through_date < body.from_date || typeof body.timezone !== "string" ||
      body.timezone.length < 1 || body.timezone.length > 100 || !Array.isArray(body.assignments) ||
      body.assignments.length < 1 || body.assignments.length > 1000) return null;
  const assignments = body.assignments.map((value) => strictObject(value, [
    "subject_membership_id", "shift_template_id", "weekdays"
  ]));
  if (assignments.some((assignment) => assignment === null || !uuid(assignment.subject_membership_id) ||
      !uuid(assignment.shift_template_id) || !Array.isArray(assignment.weekdays) ||
      assignment.weekdays.length < 1 || assignment.weekdays.length > 7 ||
      new Set(assignment.weekdays).size !== assignment.weekdays.length ||
      assignment.weekdays.some((weekday) => !Number.isInteger(weekday) || Number(weekday) < 1 || Number(weekday) > 7))) {
    return null;
  }
  return body as unknown as ScheduleDraftBody;
}

export function parsePublishScheduleBody(value: unknown): PublishScheduleBody | null {
  const body = strictObject(value, [
    "expected_version", "review_receipt_id",
    "reviewed_published_schedule_version", "acknowledged_override_ids"
  ]);
  const receiptId = body?.review_receipt_id ?? null;
  // The two deprecated fields are parsed only so an exact pre-062 committed
  // replay can reach the database's safe replay path. They never authorize a
  // new publication and are not forwarded as review evidence.
  const acknowledgments = body?.acknowledged_override_ids ?? [];
  const reviewedVersion = body?.reviewed_published_schedule_version ?? null;
  return body !== null && positiveVersion(body.expected_version) &&
    (receiptId === null || uuid(receiptId)) &&
    (reviewedVersion === null || positiveVersion(reviewedVersion)) &&
    Array.isArray(acknowledgments) && acknowledgments.length <= 1000 &&
    new Set(acknowledgments).size === acknowledgments.length && acknowledgments.every(uuid)
    ? { expected_version: body.expected_version as number,
        review_receipt_id: receiptId as string | null } : null;
}

export function parseScheduleOverrideBody(value: unknown): ScheduleOverrideBody | null {
  const body = strictObject(value, [
    "expected_version", "assignment_id", "starts_at", "ends_at", "subject_membership_id", "notes"
  ]);
  if (body === null || !positiveVersion(body.expected_version) || !uuid(body.assignment_id) ||
      !isRfc3339Instant(body.starts_at) || !isRfc3339Instant(body.ends_at) ||
      !uuid(body.subject_membership_id) ||
      (body.notes !== undefined && (typeof body.notes !== "string" || body.notes.length > 4000))) return null;
  return body as unknown as ScheduleOverrideBody;
}

export function parseCoverageGrantBody(value: unknown): CoverageGrantBody | null {
  const body = strictObject(value, [
    "subject_membership_id", "starts_at", "ends_at", "actions", "fields", "notes"
  ]);
  if (body === null || !uuid(body.subject_membership_id) || !isRfc3339Instant(body.starts_at) ||
      !isRfc3339Instant(body.ends_at) || !Array.isArray(body.actions) || body.actions.length < 1 ||
      new Set(body.actions).size !== body.actions.length ||
      body.actions.some((action) => typeof action !== "string" ||
        !COVERAGE_ACTIONS.includes(action as CoverageAction)) ||
      !Array.isArray(body.fields) || new Set(body.fields).size !== body.fields.length ||
      body.fields.some((field) => typeof field !== "string" || field.length < 1 || field.length > 100) ||
      (body.notes !== undefined && (typeof body.notes !== "string" || body.notes.trim().length < 1 ||
        body.notes.length > 4000))) {
    return null;
  }
  return body as unknown as CoverageGrantBody;
}

export function coverageGrantIntervalIsValid(body: CoverageGrantBody): boolean {
  return Date.parse(body.ends_at) > Date.parse(body.starts_at);
}

export function parseCoverageRevokeBody(value: unknown): CoverageRevokeBody | null {
  const body = strictObject(value, ["expected_version", "notes"]);
  if (body === null || !positiveVersion(body.expected_version) ||
      (body.notes !== undefined && (typeof body.notes !== "string" || body.notes.length > 4000))) return null;
  return body as unknown as CoverageRevokeBody;
}

export function coverageRevocationReason(body: CoverageRevokeBody): string | null {
  if (body.notes === undefined) return "Coverage revoked through the public API.";
  return body.notes.trim().length === 0 ? null : body.notes;
}

export function isRfc3339Instant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(value);
  if (match === null) return false;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  if (year < 1) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day && Number.isFinite(Date.parse(value));
}

export function scheduleIdempotencyKey(request: Request): string | null {
  const key = request.headers.get("idempotency-key");
  return key !== null && key.length >= 1 && key.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(key)
    ? key : null;
}

export function isScheduleJsonRequest(request: Request): boolean {
  const header = request.headers.get("content-type");
  if (header === null) return false;
  const [mediaType, ...parameters] = header.toLowerCase().split(";").map((part) => part.trim());
  return mediaType === "application/json" && parameters.every((parameter) => parameter === "charset=utf-8");
}

export async function readScheduleJson(request: Request, maximumBytes = 65_536): Promise<unknown> {
  if (request.body === null) throw new TypeError("Schedule JSON body is missing.");
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, text = "";
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maximumBytes) throw new TypeError("Schedule JSON body is too large.");
      text += decoder.decode(next.value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text) as unknown;
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function schedulingSession(current: {
  readonly session: { readonly session: { readonly id: string } };
  readonly policy: AuthenticatedPolicyContext;
}): ScheduleSessionContext {
  return current.policy.supportGrantId === undefined
    ? { sessionId: current.session.session.id }
    : { sessionId: current.session.session.id, supportGrantId: current.policy.supportGrantId };
}

export function scheduleLocationLabel(policy: AuthenticatedPolicyContext, locationId: string): string {
  return policy.locations.find((location) => location.locationId === locationId)?.name ?? "";
}

export function scheduleError(
  code: "INVALID_REQUEST" | "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" | "VERSION_CONFLICT" |
    "IDEMPOTENCY_CONFLICT" | "STATE_CONFLICT" | "INVALID_FIELDS" | "RATE_LIMITED" | "UNAVAILABLE",
  status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503,
  message: string,
  headers: Readonly<Record<string, string>> = {},
  fields?: Readonly<Record<string, string>>
): Response {
  // FX-02: `fields` names the person's own request fields that need attention (never permissions or other people).
  const body: { code: typeof code; request_id: string; message: string; fields?: Readonly<Record<string, string>> } = { code, request_id: randomUUID(), message };
  if (fields !== undefined && Object.keys(fields).length > 0) body.fields = fields;
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store, private", pragma: "no-cache", ...headers }
  });
}

export function scheduleRateLimitError(retryAfterSeconds: number): Response {
  return scheduleError("RATE_LIMITED", 429, "Too many scheduling mutation attempts.", {
    "retry-after": Math.max(1, Math.ceil(retryAfterSeconds)).toString()
  });
}

export function scheduleDatabaseError(error: unknown): Response {
  if (error instanceof SchedulingNotFoundError) {
    return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
  }
  if (error instanceof SchedulingStateConflictError) {
    return scheduleError("STATE_CONFLICT", 409, "The current schedule projection changed. Restart pagination.");
  }
  if (error instanceof TypeError) {
    return scheduleError("INVALID_FIELDS", 422, "Schedule fields are not semantically valid.");
  }
  switch (databaseErrorCode(error)) {
    case "42501":
    case "BM404":
    case "P0002":
      return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
    case "23505":
      return scheduleError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key conflicts with another request.");
    case "40001":
      return scheduleError("VERSION_CONFLICT", 409, "The schedule changed concurrently.");
    case "BM409":
    case "55000":
      return scheduleError("STATE_CONFLICT", 409, "The schedule is not in the required state.");
    case "BM422":
    case "22023":
      return scheduleError("INVALID_FIELDS", 422, "Schedule fields are not semantically valid.");
    default:
      return scheduleError("UNAVAILABLE", 503, "Scheduling is temporarily unavailable.");
  }
}

export function coverageDatabaseError(error: unknown): Response {
  if (error instanceof TypeError) {
    return scheduleError("INVALID_FIELDS", 422, "Coverage fields are not semantically valid.");
  }
  switch (databaseErrorCode(error)) {
    case "42501":
      return scheduleError("FORBIDDEN", 403, "Temporary coverage is not authorized.");
    case "BM404":
    case "P0002":
    case "BM422":
      return scheduleError("NOT_FOUND", 404, "The requested coverage scope was not found.");
    case "23505":
      return scheduleError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key conflicts with another request.");
    case "40001":
      return scheduleError("VERSION_CONFLICT", 409, "Temporary coverage changed concurrently.");
    case "BM409":
    case "55000":
      return scheduleError("STATE_CONFLICT", 409, "Temporary coverage is not in the required state.");
    default:
      return scheduleError("UNAVAILABLE", 503, "Temporary coverage is temporarily unavailable.");
  }
}

export function personalScheduleDatabaseError(error: unknown): Response {
  switch (databaseErrorCode(error)) {
    case "42501":
      return scheduleError("UNAUTHENTICATED", 401, "Personal schedule authorization is no longer active.");
    case "BM422":
    case "22023":
      return scheduleError("INVALID_REQUEST", 400, "Personal schedule pagination is invalid.");
    default:
      return scheduleError("UNAVAILABLE", 503, "Personal schedule is temporarily unavailable.");
  }
}

export function parseAssignmentLimit(value: string | null): number | null {
  if (value === null) return 50;
  return /^\d{1,3}$/u.test(value) && Number(value) >= 1 && Number(value) <= 100 ? Number(value) : null;
}
