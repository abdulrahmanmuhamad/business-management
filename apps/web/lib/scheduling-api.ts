import { randomUUID } from "node:crypto";
import { databaseErrorCode, type AuthenticatedPolicyContext, type ScheduleSessionContext } from "@bm/database";
import { SchedulingNotFoundError } from "./scheduling";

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

export interface PublishScheduleBody { readonly expected_version: number }

export interface ScheduleOverrideBody {
  readonly expected_version: number;
  readonly assignment_id: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly subject_membership_id: string;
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
  const body = strictObject(value, ["expected_version"]);
  return body !== null && positiveVersion(body.expected_version)
    ? body as unknown as PublishScheduleBody : null;
}

export function parseScheduleOverrideBody(value: unknown): ScheduleOverrideBody | null {
  const body = strictObject(value, [
    "expected_version", "assignment_id", "starts_at", "ends_at", "subject_membership_id", "notes"
  ]);
  if (body === null || !positiveVersion(body.expected_version) || !uuid(body.assignment_id) ||
      typeof body.starts_at !== "string" || typeof body.ends_at !== "string" ||
      !uuid(body.subject_membership_id) ||
      (body.notes !== undefined && (typeof body.notes !== "string" || body.notes.length > 4000))) return null;
  return body as unknown as ScheduleOverrideBody;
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
    "IDEMPOTENCY_CONFLICT" | "STATE_CONFLICT" | "INVALID_FIELDS" | "UNAVAILABLE",
  status: 400 | 401 | 403 | 404 | 409 | 422 | 503,
  message: string
): Response {
  return Response.json({ code, request_id: randomUUID(), message }, {
    status,
    headers: { "cache-control": "no-store, private", pragma: "no-cache" }
  });
}

export function scheduleDatabaseError(error: unknown): Response {
  if (error instanceof SchedulingNotFoundError) {
    return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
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

function shiftUtcDate(value: string, days: number): string {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year ?? 0, (month ?? 1) - 1, day ?? 1);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + days);
  return `${date.getUTCFullYear().toString().padStart(4, "0")}-${(date.getUTCMonth() + 1).toString().padStart(2, "0")}-${date.getUTCDate().toString().padStart(2, "0")}`;
}

export interface AssignmentCursor {
  readonly fromDate: string;
  readonly throughDate: string;
  readonly offset: number;
}

export function initialAssignmentCursor(now = new Date()): AssignmentCursor {
  const utcDate = now.toISOString().slice(0, 10);
  return { fromDate: shiftUtcDate(utcDate, -1), throughDate: shiftUtcDate(utcDate, 365), offset: 0 };
}

export function encodeAssignmentCursor(cursor: AssignmentCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, f: cursor.fromDate, t: cursor.throughDate, o: cursor.offset }))
    .toString("base64url");
}

export function parseAssignmentCursor(value: string | null, now = new Date()): AssignmentCursor | null {
  if (value === null) return initialAssignmentCursor(now);
  if (value.length < 1 || value.length > 2000) return null;
  try {
    const parsed = strictObject(JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown, ["v", "f", "t", "o"]);
    if (parsed === null || parsed.v !== 1 || !finiteDate(parsed.f) || !finiteDate(parsed.t) ||
        parsed.t < parsed.f || !Number.isSafeInteger(parsed.o) || Number(parsed.o) < 0) return null;
    const from = Date.parse(`${parsed.f}T00:00:00Z`), through = Date.parse(`${parsed.t}T00:00:00Z`);
    if ((through - from) / 86_400_000 > 366) return null;
    return { fromDate: parsed.f, throughDate: parsed.t, offset: Number(parsed.o) };
  } catch {
    return null;
  }
}

export function parseAssignmentLimit(value: string | null): number | null {
  if (value === null) return 50;
  return /^\d{1,3}$/u.test(value) && Number(value) >= 1 && Number(value) <= 100 ? Number(value) : null;
}
