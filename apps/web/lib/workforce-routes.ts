import {
  cancelOwnUnscheduledWork, correctOwnTimeLog, correctOwnUnscheduledWork, correctTimeLog,
  correctUnscheduledWork, createEmployeeLocation, createOwnTimeLog, createTimeLog,
  getOwnUnscheduledWork, getReviewableUnscheduledWork, listLocationEmployeeLocationsBridge,
  listLocationTimeLogsBridge, listOwnEmployeeLocationsBridge, listOwnTimeLogs,
  listOwnUnscheduledWork, listReviewableUnscheduledWork, reviewUnscheduledWork, setEffectiveRate,
  setPayday, submitOwnUnscheduledWork, submitUnscheduledWork, updateEmployeeLocation,
  getWeeklyWorkforceComparison, weeklyWorkforceStatuses,
  type WeeklyWorkforceStatus, type WorkforceContinuation
} from "@bm/database";
import { requireSameOrigin, requireSameOriginRead, uuidString } from "./api-security";
import {
  consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit,
  type BusinessMutationOperation, type BusinessReadOperation
} from "./business-rate-limit";
import { authenticatedContext, policyPool } from "./server-context";
import {
  encodeWeeklyWorkforceCursor, encodeWorkforceCursor, parseCancellation, parseDecision, parseEmployeeLocationChange,
  parseEmployeeLocationCreate, parsePayday, parseRate, parseTimeLogCorrection, parseTimeLogCreate,
  parseUnscheduledCorrection, parseUnscheduledCreate, parseWorkforceCursor, parseWorkforceLimit,
  parseWeeklyWorkforceCursor, projectEmployeeLocation, projectOwnEmployeeLocation, projectReceipt, projectTimeLog,
  projectWeeklyWorkforce,
  projectUnscheduled, readWorkforceJson, validListQuery, workforceCursorSecret,
  workforceDatabaseError, workforceError, workforceIdempotencyKey, workforceJsonRequest,
  workforceRateLimitError, workforceSession, workforceSuccess,
  type WeeklyWorkforceCursorScope, type WorkforceCursorScope
} from "./workforce-api";

type Current = NonNullable<Awaited<ReturnType<typeof authenticatedContext>>>;
type Params<T> = { params: Promise<T> };

async function current(request: Request, allowListQuery = false): Promise<Current | Response> {
  const originAllowed = request.method === "GET" || request.method === "HEAD"
    ? requireSameOriginRead(request)
    : requireSameOrigin(request);
  if (!originAllowed) return workforceError("FORBIDDEN", 403, "Request origin is not authorized.");
  if (!allowListQuery && new URL(request.url).searchParams.size !== 0) {
    return workforceError("INVALID_REQUEST", 400, "Query parameters are not accepted for this operation.");
  }
  const value = await authenticatedContext();
  if (value === null) return workforceError("UNAUTHENTICATED", 401, "Authentication is required.");
  if (value.policy.tenantId === undefined) return workforceError("NOT_FOUND", 404, "The requested workforce scope was not found.");
  return value;
}
function isResponse(value: Current | Response): value is Response { return value instanceof Response; }
function tenantId(value: Current): string {
  if (value.policy.tenantId === undefined) throw new TypeError("Authenticated tenant context is missing.");
  return value.policy.tenantId;
}
function mutationLimit(value: Current, operation: BusinessMutationOperation): Response | null {
  const result = consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id,
    tenantId: tenantId(value), operation });
  return result.allowed ? null : workforceRateLimitError(result.retryAfterSeconds);
}
function readLimit(value: Current, operation: BusinessReadOperation, locationId: string): Response | null {
  const result = consumeBusinessReadRateLimit({ actorUserId: value.session.user.id,
    tenantId: tenantId(value), sessionId: value.session.session.id,
    supportGrantId: value.policy.supportGrantId ?? null, locationId, operation });
  return result.allowed ? null : workforceRateLimitError(result.retryAfterSeconds);
}
async function body<T>(request: Request, parser: (value: unknown) => T | null): Promise<T | null> {
  if (!workforceJsonRequest(request)) return null;
  return parser(await readWorkforceJson(request).catch(() => null));
}
function key(request: Request): string | null { return workforceIdempotencyKey(request); }
function pathId(value: string): string | null { return uuidString(value); }

async function listInput(request: Request, base: Omit<WorkforceCursorScope, "limit">): Promise<{
  readonly limit: number; readonly continuation?: WorkforceContinuation
} | null> {
  const url = new URL(request.url); if (!validListQuery(url)) return null;
  const requested = url.searchParams.has("limit") ? parseWorkforceLimit(url.searchParams.get("limit")) : null;
  if (url.searchParams.has("limit") && requested === null) return null;
  const cursorValue = url.searchParams.get("cursor");
  const continuation = cursorValue === null ? undefined : parseWorkforceCursor(cursorValue, workforceCursorSecret(), { ...base, limit: requested });
  if (cursorValue !== null && continuation === null) return null;
  return { limit: continuation?.limit ?? requested ?? 50,
    ...(continuation === undefined || continuation === null ? {} : { continuation }) };
}
function nextCursor(base: Omit<WorkforceCursorScope, "limit">, continuation: WorkforceContinuation | null) {
  return continuation === null ? null : encodeWorkforceCursor(workforceCursorSecret(), { ...base, limit: continuation.limit }, continuation);
}
function personalScope(value: Current, family: WorkforceContinuation["family"], mode: "self" | "reviewable") {
  return { family, mode, actorUserId: value.session.user.id, sessionId: value.session.session.id,
    tenantId: tenantId(value), supportGrantId: value.policy.supportGrantId ?? null, locationId: null } as const;
}
function locationScope(value: Current, family: WorkforceContinuation["family"], locationId: string) {
  return { family, mode: "location" as const, actorUserId: value.session.user.id, sessionId: value.session.session.id,
    tenantId: tenantId(value), supportGrantId: value.policy.supportGrantId ?? null, locationId };
}

const WEEK_DATE = /^\d{4}-\d{2}-\d{2}$/u;
interface WeeklyQuery {
  readonly locationId: string;
  readonly weekStart: string;
  readonly employeeLocationId?: string;
  readonly statuses: readonly WeeklyWorkforceStatus[];
  readonly limit: number;
  readonly cursor?: ReturnType<typeof parseWeeklyWorkforceCursor> extends infer T ? Exclude<T, null> : never;
  readonly scope: WeeklyWorkforceCursorScope;
}
function validDate(value: string): boolean {
  if (!WEEK_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value && parsed.getUTCDay() === 1;
}
function weeklyQuery(
  request: Request,
  value: Current,
  mode: "self" | "management",
  pathLocationId?: string
): WeeklyQuery | null {
  const url = new URL(request.url);
  const allowed = new Set(["week", "location_id", "employee_location_id", "status", "cursor", "limit"]);
  if ([...url.searchParams.keys()].some((name) => !allowed.has(name)) ||
      url.searchParams.getAll("week").length !== 1 ||
      url.searchParams.getAll("location_id").length > 1 ||
      url.searchParams.getAll("employee_location_id").length > 1 ||
      url.searchParams.getAll("cursor").length > 1 ||
      url.searchParams.getAll("limit").length > 1) return null;
  const locationId = pathLocationId ?? url.searchParams.get("location_id");
  const weekStart = url.searchParams.get("week");
  const employeeLocationId = url.searchParams.get("employee_location_id");
  if (locationId === null || pathId(locationId) === null || weekStart === null || !validDate(weekStart) ||
      (employeeLocationId !== null && pathId(employeeLocationId) === null)) return null;
  if (mode === "management" && url.searchParams.has("location_id")) return null;
  const requestedLimit = url.searchParams.has("limit") ? parseWorkforceLimit(url.searchParams.get("limit")) : null;
  if (url.searchParams.has("limit") && requestedLimit === null) return null;
  const requestedStatuses = url.searchParams.getAll("status");
  if (requestedStatuses.length > weeklyWorkforceStatuses.length ||
      new Set(requestedStatuses).size !== requestedStatuses.length ||
      requestedStatuses.some((status) => !weeklyWorkforceStatuses.includes(status as WeeklyWorkforceStatus))) return null;
  const statuses = weeklyWorkforceStatuses.filter((status) => requestedStatuses.includes(status));
  const scope: WeeklyWorkforceCursorScope = {
    mode,
    actorUserId: value.session.user.id,
    sessionId: value.session.session.id,
    tenantId: tenantId(value),
    supportGrantId: value.policy.supportGrantId ?? null,
    locationId,
    weekStart,
    employeeLocationId,
    statuses,
    limit: requestedLimit
  };
  const cursorValue = url.searchParams.get("cursor");
  const cursor = cursorValue === null ? undefined : parseWeeklyWorkforceCursor(
    cursorValue, workforceCursorSecret(), scope
  );
  if (cursorValue !== null && cursor === null) return null;
  return {
    locationId,
    weekStart,
    ...(employeeLocationId === null ? {} : { employeeLocationId }),
    statuses,
    limit: cursor?.scope.limit ?? requestedLimit ?? 50,
    ...(cursor === undefined || cursor === null ? {} : { cursor }),
    scope: { ...scope, limit: cursor?.scope.limit ?? requestedLimit ?? 50 }
  };
}
async function weeklyComparison(
  value: Current,
  parsed: WeeklyQuery,
  subjectSelf: boolean
): Promise<Response> {
  const limited = readLimit(value, "workforce.weekly_comparison.read", parsed.locationId);
  if (limited) return limited;
  try {
    const result = await getWeeklyWorkforceComparison(policyPool(), {
      ...workforceSession(value),
      locationId: parsed.locationId,
      weekStart: parsed.weekStart,
      subjectSelf,
      ...(parsed.employeeLocationId === undefined ? {} : { employeeLocationId: parsed.employeeLocationId }),
      statuses: parsed.statuses,
      limit: parsed.limit,
      ...(parsed.cursor === undefined ? {} : {
        snapshot: {
          asOf: parsed.cursor.state.asOf,
          headFence: parsed.cursor.state.headFence
        },
        after: parsed.cursor.state.after
      })
    });
    if (result === null) return workforceError("NOT_FOUND", 404, "The requested weekly workforce scope was not found.");
    const nextCursor = result.next_key === null ? null : encodeWeeklyWorkforceCursor(
      workforceCursorSecret(), parsed.scope, {
        v: 1,
        asOf: result.as_of,
        headFence: result.head_fence,
        after: {
          sortAt: result.next_key.sort_at,
          sortKind: result.next_key.sort_kind,
          rowId: result.next_key.row_id
        }
      }
    );
    return workforceSuccess(projectWeeklyWorkforce(result, nextCursor));
  } catch (error) {
    return workforceDatabaseError(error, true);
  }
}

export async function ownWeeklyComparisonGET(request: Request) {
  const value = await current(request, true); if (isResponse(value)) return value;
  const parsed = weeklyQuery(request, value, "self");
  if (parsed === null) return workforceError("INVALID_REQUEST", 400, "Weekly workforce query is invalid.");
  return weeklyComparison(value, parsed, true);
}

export async function locationWeeklyComparisonGET(
  request: Request,
  route: Params<{ locationId: string }>
) {
  const value = await current(request, true); if (isResponse(value)) return value;
  const { locationId } = await route.params;
  if (pathId(locationId) === null) return workforceError("NOT_FOUND", 404, "The requested location was not found.");
  const parsed = weeklyQuery(request, value, "management", locationId);
  if (parsed === null) return workforceError("INVALID_REQUEST", 400, "Weekly workforce query is invalid.");
  return weeklyComparison(value, parsed, false);
}

export async function postOwnTimeLog(request: Request) {
  const value = await current(request); if (isResponse(value)) return value;
  const limited = mutationLimit(value, "workforce.time_log.create"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseTimeLogCreate);
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and time-log body are required.");
  try { return workforceSuccess(projectTimeLog(await createOwnTimeLog(policyPool(), { ...workforceSession(value), ...parsed, idempotencyKey })), 201); }
  catch (error) { return workforceDatabaseError(error); }
}
export async function getOwnTimeLogs(request: Request) {
  const value = await current(request, true); if (isResponse(value)) return value;
  const limited = readLimit(value, "workforce.time_log.read", tenantId(value)); if (limited) return limited;
  const scope = personalScope(value, "time_logs", "self"), input = await listInput(request, scope);
  if (input === null) return workforceError("INVALID_REQUEST", 400, "Time-log query is invalid.");
  try { const page = await listOwnTimeLogs(policyPool(), { sessionId: value.session.session.id, ...input });
    return workforceSuccess({ items: page.items.map(projectTimeLog), next_cursor: nextCursor(scope, page.continuation) }); }
  catch (error) { return workforceDatabaseError(error); }
}
export async function postOwnTimeLogCorrection(request: Request, context: Params<{ logId: string }>) {
  const value = await current(request); if (isResponse(value)) return value;
  const limited = mutationLimit(value, "workforce.time_log.correct"); if (limited) return limited;
  const { logId } = await context.params, idempotencyKey = key(request), parsed = await body(request, parseTimeLogCorrection);
  if (pathId(logId) === null) return workforceError("NOT_FOUND", 404, "The requested time log was not found.");
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and correction body are required.");
  try { return workforceSuccess(projectReceipt(await correctOwnTimeLog(policyPool(), { sessionId: value.session.session.id, timeLogId: logId, ...parsed, idempotencyKey }))); }
  catch (error) { return workforceDatabaseError(error, true); }
}
export async function locationTimeLogsGET(request: Request, context: Params<{ locationId: string }>) {
  const value = await current(request, true); if (isResponse(value)) return value; const { locationId } = await context.params;
  if (pathId(locationId) === null) return workforceError("NOT_FOUND", 404, "The requested location was not found.");
  const limited = readLimit(value, "workforce.time_log.read", locationId); if (limited) return limited;
  const scope = locationScope(value, "time_logs", locationId), input = await listInput(request, scope);
  if (input === null) return workforceError("INVALID_REQUEST", 400, "Time-log query is invalid.");
  try { const page = await listLocationTimeLogsBridge(policyPool(), { ...workforceSession(value), locationId, ...input });
    if (page === null) return workforceError("NOT_FOUND", 404, "The requested location was not found.");
    return workforceSuccess({ items: page.items.map(projectTimeLog), next_cursor: nextCursor(scope, page.continuation) }); }
  catch (error) { return workforceDatabaseError(error); }
}
export async function locationTimeLogsPOST(request: Request, context: Params<{ locationId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { locationId } = await context.params;
  const limited = mutationLimit(value, "workforce.time_log.create"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseTimeLogCreate);
  if (pathId(locationId) === null) return workforceError("NOT_FOUND", 404, "The requested location was not found.");
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and time-log body are required.");
  try { return workforceSuccess(projectTimeLog(await createTimeLog(policyPool(), { ...workforceSession(value), locationId, ...parsed, idempotencyKey })), 201); }
  catch (error) { return workforceDatabaseError(error); }
}
export async function postLocationTimeLogCorrection(request: Request, context: Params<{ locationId: string; logId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { locationId, logId } = await context.params;
  const limited = mutationLimit(value, "workforce.time_log.correct"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseTimeLogCorrection);
  if (pathId(locationId) === null || pathId(logId) === null) return workforceError("NOT_FOUND", 404, "The requested time log was not found.");
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and correction body are required.");
  try { return workforceSuccess(projectReceipt(await correctTimeLog(policyPool(), { ...workforceSession(value), locationId, timeLogId: logId, ...parsed, idempotencyKey }))); }
  catch (error) { return workforceDatabaseError(error, true); }
}

export async function employeeLocationsPOST(request: Request, context: Params<{ locationId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { locationId } = await context.params;
  const limited = mutationLimit(value, "workforce.employee_location.create"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseEmployeeLocationCreate);
  if (pathId(locationId) === null) return workforceError("NOT_FOUND", 404, "The requested location was not found.");
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and employee-location body are required.");
  try { return workforceSuccess(projectEmployeeLocation(await createEmployeeLocation(policyPool(), { ...workforceSession(value), locationId, ...parsed, idempotencyKey }))); }
  catch (error) { return workforceDatabaseError(error); }
}
export async function employeeLocationsGET(request: Request, context: Params<{ locationId: string }>) {
  const value = await current(request, true); if (isResponse(value)) return value; const { locationId } = await context.params;
  if (pathId(locationId) === null) return workforceError("NOT_FOUND", 404, "The requested location was not found.");
  const limited = readLimit(value, "workforce.employee_location.read", locationId); if (limited) return limited;
  const scope = locationScope(value, "employee_locations", locationId), input = await listInput(request, scope);
  if (input === null) return workforceError("INVALID_REQUEST", 400, "Employee-location query is invalid.");
  try { const page = await listLocationEmployeeLocationsBridge(policyPool(), { ...workforceSession(value), locationId, ...input });
    if (page === null) return workforceError("NOT_FOUND", 404, "The requested location was not found.");
    return workforceSuccess({ items: page.items.map(projectEmployeeLocation), next_cursor: nextCursor(scope, page.continuation) }); }
  catch (error) { return workforceDatabaseError(error); }
}
export async function patchEmployeeLocation(request: Request, context: Params<{ locationId: string; employeeLocationId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { locationId, employeeLocationId } = await context.params;
  const limited = mutationLimit(value, "workforce.employee_location.update"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseEmployeeLocationChange);
  if (pathId(locationId) === null || pathId(employeeLocationId) === null) return workforceError("NOT_FOUND", 404, "The requested employee-location was not found.");
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and employee-location body are required.");
  try { return workforceSuccess(projectEmployeeLocation(await updateEmployeeLocation(policyPool(), { ...workforceSession(value), locationId, employeeLocationId, ...parsed, idempotencyKey }))); }
  catch (error) { return workforceDatabaseError(error, true); }
}
export async function getOwnEmployeeLocations(request: Request) {
  const value = await current(request, true); if (isResponse(value)) return value;
  const limited = readLimit(value, "workforce.employee_location.read", tenantId(value)); if (limited) return limited;
  const scope = personalScope(value, "employee_locations", "self"), input = await listInput(request, scope);
  if (input === null) return workforceError("INVALID_REQUEST", 400, "Employee-location query is invalid.");
  try { const page = await listOwnEmployeeLocationsBridge(policyPool(), { sessionId: value.session.session.id, ...input });
    return workforceSuccess({ items: page.items.map(projectOwnEmployeeLocation), next_cursor: nextCursor(scope, page.continuation) }); }
  catch (error) { return workforceDatabaseError(error); }
}
export async function postRate(request: Request, context: Params<{ locationId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { locationId } = await context.params;
  const limited = mutationLimit(value, "workforce.rate.set"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseRate);
  if (pathId(locationId) === null) return workforceError("NOT_FOUND", 404, "The requested location was not found.");
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and rate body are required.");
  try { return workforceSuccess(projectReceipt(await setEffectiveRate(policyPool(), { ...workforceSession(value), locationId, ...parsed, idempotencyKey }))); }
  catch (error) { return workforceDatabaseError(error); }
}
export async function postPayday(request: Request, context: Params<{ locationId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { locationId } = await context.params;
  const limited = mutationLimit(value, "workforce.payday.set"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parsePayday);
  if (pathId(locationId) === null) return workforceError("NOT_FOUND", 404, "The requested location was not found.");
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and payday body are required.");
  try { return workforceSuccess(projectReceipt(await setPayday(policyPool(), { ...workforceSession(value), locationId, ...parsed, idempotencyKey }))); }
  catch (error) { return workforceDatabaseError(error); }
}

export async function ownUnscheduledPOST(request: Request) {
  const value = await current(request); if (isResponse(value)) return value;
  const limited = mutationLimit(value, "workforce.unscheduled.submit"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseUnscheduledCreate);
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and unscheduled-work body are required.");
  try { return workforceSuccess(projectUnscheduled(await submitOwnUnscheduledWork(policyPool(), { sessionId: value.session.session.id, ...parsed, idempotencyKey })), 201); }
  catch (error) { return workforceDatabaseError(error); }
}
export async function ownUnscheduledGET(request: Request) {
  const value = await current(request, true); if (isResponse(value)) return value;
  const limited = readLimit(value, "workforce.unscheduled.read", tenantId(value)); if (limited) return limited;
  const scope = personalScope(value, "unscheduled_work", "self"), input = await listInput(request, scope);
  if (input === null) return workforceError("INVALID_REQUEST", 400, "Unscheduled-work query is invalid.");
  try { const page = await listOwnUnscheduledWork(policyPool(), { sessionId: value.session.session.id, ...input });
    return workforceSuccess({ items: page.items.map(projectUnscheduled), next_cursor: nextCursor(scope, page.continuation) }); }
  catch (error) { return workforceDatabaseError(error); }
}
export async function getOwnUnscheduled(request: Request, context: Params<{ exceptionId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { exceptionId } = await context.params;
  if (pathId(exceptionId) === null) return workforceError("NOT_FOUND", 404, "The requested unscheduled-work record was not found.");
  const limited = readLimit(value, "workforce.unscheduled.read", tenantId(value)); if (limited) return limited;
  try { const result = await getOwnUnscheduledWork(policyPool(), { sessionId: value.session.session.id, exceptionId });
    return result === null ? workforceError("NOT_FOUND", 404, "The requested unscheduled-work record was not found.") : workforceSuccess(projectUnscheduled(result)); }
  catch (error) { return workforceDatabaseError(error, true); }
}
export async function correctOwnUnscheduled(request: Request, context: Params<{ exceptionId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { exceptionId } = await context.params;
  const limited = mutationLimit(value, "workforce.unscheduled.correct"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseUnscheduledCorrection);
  if (pathId(exceptionId) === null) return workforceError("NOT_FOUND", 404, "The requested unscheduled-work record was not found.");
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and correction body are required.");
  try { return workforceSuccess(projectUnscheduled(await correctOwnUnscheduledWork(policyPool(), { sessionId: value.session.session.id, exceptionId, ...parsed, idempotencyKey }))); }
  catch (error) { return workforceDatabaseError(error, true); }
}
export async function cancelOwnUnscheduled(request: Request, context: Params<{ exceptionId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { exceptionId } = await context.params;
  const limited = mutationLimit(value, "workforce.unscheduled.cancel"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseCancellation);
  if (pathId(exceptionId) === null) return workforceError("NOT_FOUND", 404, "The requested unscheduled-work record was not found.");
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and cancellation body are required.");
  try { return workforceSuccess(projectReceipt(await cancelOwnUnscheduledWork(policyPool(), { sessionId: value.session.session.id, exceptionId, ...parsed, idempotencyKey }))); }
  catch (error) { return workforceDatabaseError(error, true); }
}
export async function submitEmployeeUnscheduled(request: Request, context: Params<{ locationId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { locationId } = await context.params;
  const limited = mutationLimit(value, "workforce.unscheduled.submit"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseUnscheduledCreate);
  if (pathId(locationId) === null) return workforceError("NOT_FOUND", 404, "The requested location was not found.");
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and unscheduled-work body are required.");
  try { return workforceSuccess(projectUnscheduled(await submitUnscheduledWork(policyPool(), { ...workforceSession(value), locationId, ...parsed, idempotencyKey })), 201); }
  catch (error) { return workforceDatabaseError(error); }
}
export async function reviewableUnscheduledGET(request: Request) {
  const value = await current(request, true); if (isResponse(value)) return value;
  const limited = readLimit(value, "workforce.unscheduled.read", tenantId(value)); if (limited) return limited;
  const scope = personalScope(value, "unscheduled_work", "reviewable"), input = await listInput(request, scope);
  if (input === null) return workforceError("INVALID_REQUEST", 400, "Unscheduled-work query is invalid.");
  try { const page = await listReviewableUnscheduledWork(policyPool(), { ...workforceSession(value), ...input });
    return workforceSuccess({ items: page.items.map(projectUnscheduled), next_cursor: nextCursor(scope, page.continuation) }); }
  catch (error) { return workforceDatabaseError(error); }
}
export async function getReviewableUnscheduled(request: Request, context: Params<{ exceptionId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { exceptionId } = await context.params;
  if (pathId(exceptionId) === null) return workforceError("NOT_FOUND", 404, "The requested unscheduled-work record was not found.");
  const limited = readLimit(value, "workforce.unscheduled.read", tenantId(value)); if (limited) return limited;
  try { const result = await getReviewableUnscheduledWork(policyPool(), { ...workforceSession(value), exceptionId });
    return result === null ? workforceError("NOT_FOUND", 404, "The requested unscheduled-work record was not found.") : workforceSuccess(projectUnscheduled(result)); }
  catch (error) { return workforceDatabaseError(error, true); }
}
export async function decideUnscheduled(request: Request, context: Params<{ exceptionId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { exceptionId } = await context.params;
  const limited = mutationLimit(value, "workforce.unscheduled.review"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseDecision);
  if (pathId(exceptionId) === null) return workforceError("NOT_FOUND", 404, "The requested unscheduled-work record was not found.");
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and decision body are required.");
  try { return workforceSuccess(projectUnscheduled(await reviewUnscheduledWork(policyPool(), { ...workforceSession(value), exceptionId, ...parsed, idempotencyKey }))); }
  catch (error) { return workforceDatabaseError(error, true); }
}
export async function correctReviewedUnscheduled(request: Request, context: Params<{ exceptionId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { exceptionId } = await context.params;
  const limited = mutationLimit(value, "workforce.unscheduled.correct"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseUnscheduledCorrection);
  if (pathId(exceptionId) === null) return workforceError("NOT_FOUND", 404, "The requested unscheduled-work record was not found.");
  if (idempotencyKey === null || parsed === null) return workforceError("INVALID_REQUEST", 400, "A valid idempotency key and correction body are required.");
  try { return workforceSuccess(projectUnscheduled(await correctUnscheduledWork(policyPool(), { ...workforceSession(value), exceptionId, ...parsed, idempotencyKey }))); }
  catch (error) { return workforceDatabaseError(error, true); }
}
