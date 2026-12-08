import {
  allocateRecordedPayment, cancelOwnAdvance, createManagerAdvance, decideEmployeeAdvance,
  getAuthorizedAdvance, getOwnPay, listAdvanceRepaymentHistory, listTeamPay, listAuthorizedAdvances,
  listOwnAdvances, recordAdvanceRepayment, requestOwnAdvance, reverseAdvanceRepayment
} from "@bm/database";
import { requireSameOrigin, requireSameOriginRead } from "./api-security";
import {
  consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit,
  type BusinessMutationOperation, type BusinessReadOperation
} from "./business-rate-limit";
import { authenticatedContext, policyPool } from "./server-context";
import {
  encodePayrollCursor, parseAdvanceCancellation, parseAdvanceCreate, parseAdvanceDecision,
  parseLimit, parseManagerAdvanceCreate, parsePayAllocation, parsePayrollCursor,
  parseRepaymentCreate, parseRepaymentReversal, payrollFieldProblems, payrollCursorSecret, payrollDatabaseError,
  payrollError, payrollExactTargetError, payrollIdempotencyKey, payrollJsonRequest, payrollRateLimitError,
  payrollSession, payrollSuccess, projectAdvance, projectReceipt, projectRepayment,
  readPayrollJson, uuidString, validCursorQuery, validRepaymentQuery,
  type PayrollCursorKind, type PayrollCursorScope
} from "./payroll-api";

type Current = NonNullable<Awaited<ReturnType<typeof authenticatedContext>>>;
type Params<T> = { params: Promise<T> };

async function current(request: Request, allowListQuery = false): Promise<Current | Response> {
  const originAllowed = request.method === "GET" || request.method === "HEAD"
    ? requireSameOriginRead(request)
    : requireSameOrigin(request);
  if (!originAllowed) return payrollError("FORBIDDEN", 403, "Request origin is not authorized.");
  if (!allowListQuery && new URL(request.url).searchParams.size !== 0) {
    return payrollError("INVALID_REQUEST", 400, "Query parameters are not accepted for this operation.");
  }
  const value = await authenticatedContext();
  if (value === null) return payrollError("UNAUTHENTICATED", 401, "Authentication is required.");
  if (value.policy.tenantId === undefined) return payrollError("NOT_FOUND", 404, "The requested payroll scope was not found.");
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
  return result.allowed ? null : payrollRateLimitError(result.retryAfterSeconds);
}
function readLimit(value: Current, operation: BusinessReadOperation, locationId: string): Response | null {
  const result = consumeBusinessReadRateLimit({ actorUserId: value.session.user.id,
    tenantId: tenantId(value), sessionId: value.session.session.id,
    supportGrantId: value.policy.supportGrantId ?? null, locationId, operation });
  return result.allowed ? null : payrollRateLimitError(result.retryAfterSeconds);
}
/** The last refused body's field problems, per request (FX-02). */
const problemsOf = new WeakMap<Request, Record<string, string>>();
async function body<T>(request: Request, parser: (value: unknown) => T | null): Promise<T | null> {
  if (!payrollJsonRequest(request)) return null;
  const raw = await readPayrollJson(request).catch(() => null);
  const parsed = parser(raw);
  if (parsed === null) problemsOf.set(request, payrollFieldProblems(parser, raw));
  return parsed;
}
/** A refusal that names the fields when there are any (FX-02), otherwise the route's own message. */
function refusedBody(request: Request, message: string) {
  const problems = problemsOf.get(request) ?? {};
  const names = Object.keys(problems);
  return names.length > 0
    ? payrollError("INVALID_REQUEST", 400, names.length === 1 ? problems[names[0] as string] as string : "Check the highlighted fields.", {}, problems)
    : payrollError("INVALID_REQUEST", 400, message);
}
function key(request: Request): string | null { return payrollIdempotencyKey(request); }
function pathId(value: string): string | null { return uuidString(value); }
function scope(value: Current, kind: PayrollCursorKind): PayrollCursorScope {
  return { kind, actorUserId: value.session.user.id, sessionId: value.session.session.id,
    tenantId: tenantId(value), supportGrantId: value.policy.supportGrantId ?? null, limit: null };
}
async function cursorInput(request: Request, base: PayrollCursorScope) {
  const url = new URL(request.url);
  if (!validCursorQuery(url)) return null;
  const requested = url.searchParams.has("limit") ? parseLimit(url.searchParams.get("limit")) : null;
  if (url.searchParams.has("limit") && requested === null) return null;
  const cursorValue = url.searchParams.get("cursor");
  const cursor = cursorValue === null ? null : parsePayrollCursor(cursorValue, payrollCursorSecret(), { ...base, limit: requested });
  if (cursorValue !== null && cursor === null) return null;
  return { limit: cursor?.limit ?? requested ?? 50, after: cursor?.after };
}
function nextCursor(base: PayrollCursorScope, limit: number, kind: PayrollCursorKind, after: string | null) {
  return after === null ? null : encodePayrollCursor(payrollCursorSecret(), { ...base, limit }, { v: 1, kind, after, limit });
}

/** Advances are the owner's (owner, 14 Nov 2026): a manager does not list, decide, create or repay them. */
function managerRefused(value: Current): Response | null {
  return value.policy.supportGrantId === undefined && value.policy.membership?.role === "manager"
    ? payrollError("FORBIDDEN", 403, "Advances are handled by the owner.") : null;
}

export async function ownPayGET(request: Request) {
  const value = await current(request, true); if (isResponse(value)) return value;
  const limited = readLimit(value, "payroll.pay.read", tenantId(value)); if (limited) return limited;
  const base = scope(value, "own_pay"), input = await cursorInput(request, base);
  if (input === null) return payrollError("INVALID_REQUEST", 400, "Own-pay query is invalid.");
  try {
    const page = await getOwnPay(policyPool(), { sessionId: value.session.session.id,
      ...(input.after === undefined ? {} : { afterEmployeeLocationId: input.after }), limit: input.limit });
    return payrollSuccess({ items: page.items });
  } catch (error) { return payrollDatabaseError(error); }
}
export async function teamPayGET(request: Request, context: Params<{ locationId: string }>) {
  const value = await current(request, true); if (isResponse(value)) return value;
  const locationId = pathId((await context.params).locationId);
  if (locationId === null) return payrollError("NOT_FOUND", 404, "The requested payroll scope was not found.");
  const limited = readLimit(value, "payroll.pay.read", locationId); if (limited) return limited;
  const base = { ...scope(value, "team_pay"), locationId }, input = await cursorInput(request, base);
  if (input === null) return payrollError("INVALID_REQUEST", 400, "Team pay query is invalid.");
  try {
    const page = await listTeamPay(policyPool(), { ...payrollSession(value), locationId,
      ...(input.after === undefined ? {} : { afterEmployeeLocationId: input.after }), limit: input.limit });
    if (page === null) return payrollError("NOT_FOUND", 404, "The requested payroll scope was not found.");
    return payrollSuccess({ items: page.items, next_cursor: nextCursor(base, input.limit, "team_pay", page.next_after) });
  } catch (error) { return payrollDatabaseError(error); }
}
export async function ownAdvancesGET(request: Request) {
  const value = await current(request, true); if (isResponse(value)) return value;
  const limited = readLimit(value, "payroll.advance.read", tenantId(value)); if (limited) return limited;
  const base = scope(value, "own_advances"), input = await cursorInput(request, base);
  if (input === null) return payrollError("INVALID_REQUEST", 400, "Advance query is invalid.");
  try {
    const page = await listOwnAdvances(policyPool(), { sessionId: value.session.session.id,
      ...(input.after === undefined ? {} : { afterAdvanceId: input.after }), limit: input.limit });
    return payrollSuccess({ items: page.items.map(projectAdvance),
      next_cursor: nextCursor(base, input.limit, "own_advances", page.next_cursor) });
  } catch (error) { return payrollDatabaseError(error); }
}
export async function ownAdvancesPOST(request: Request) {
  const value = await current(request); if (isResponse(value)) return value;
  const limited = mutationLimit(value, "payroll.advance.request"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseAdvanceCreate);
  if (idempotencyKey === null || parsed === null) {
    return refusedBody(request, "A valid idempotency key and advance body are required.");
  }
  try {
    return payrollSuccess(projectAdvance(await requestOwnAdvance(policyPool(), {
      sessionId: value.session.session.id, employeeLocationId: parsed.employeeLocationId,
      amount: parsed.amount, requestedDate: parsed.requestedDate, idempotencyKey,
      ...(parsed.notes === undefined ? {} : { notes: parsed.notes })
    })), 201);
  } catch (error) { return payrollDatabaseError(error); }
}
export async function advanceDecisionPOST(request: Request, context: Params<{ advanceId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const refusedManager = managerRefused(value); if (refusedManager) return refusedManager; const { advanceId } = await context.params;
  const limited = mutationLimit(value, "payroll.advance.decide"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseAdvanceDecision);
  if (pathId(advanceId) === null) return payrollError("NOT_FOUND", 404, "The requested advance was not found.");
  if (idempotencyKey === null || parsed === null) return refusedBody(request, "A valid idempotency key and decision body are required.");
  const input = { ...payrollSession(value), advanceId, expectedVersion: parsed.expectedVersion,
    decision: parsed.decision, idempotencyKey, ...(parsed.reason === undefined ? {} : { reason: parsed.reason }) };
  try { return payrollSuccess(projectAdvance(await decideEmployeeAdvance(policyPool(), input))); }
  catch (error) { return payrollExactTargetError(error, "The requested advance was not found."); }
}
export async function managerAdvancesPOST(request: Request, context: Params<{ locationId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const refusedManager = managerRefused(value); if (refusedManager) return refusedManager; const { locationId } = await context.params;
  const limited = mutationLimit(value, "payroll.advance.manager_create"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseManagerAdvanceCreate);
  if (pathId(locationId) === null) return payrollError("NOT_FOUND", 404, "The requested location was not found.");
  if (idempotencyKey === null || parsed === null) return refusedBody(request, "A valid idempotency key and manager advance body are required.");
  try { return payrollSuccess(projectAdvance(await createManagerAdvance(policyPool(), { ...payrollSession(value), locationId,
    employeeLocationId: parsed.employeeLocationId, amount: parsed.amount, idempotencyKey,
    ...(parsed.notes === undefined ? {} : { notes: parsed.notes }) })), 201); }
  catch (error) { return payrollDatabaseError(error); }
}
export async function payAllocationsPOST(request: Request, context: Params<{ locationId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { locationId } = await context.params;
  const limited = mutationLimit(value, "payroll.payment.allocate"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parsePayAllocation);
  if (pathId(locationId) === null) return payrollError("NOT_FOUND", 404, "The requested location was not found.");
  if (idempotencyKey === null || parsed === null) return refusedBody(request, "A valid idempotency key and pay allocation body are required.");
  try { return payrollSuccess(projectReceipt(await allocateRecordedPayment(policyPool(), { ...payrollSession(value), locationId, ...parsed, idempotencyKey })), 201); }
  catch (error) { return payrollDatabaseError(error); }
}
export async function advancesGET(request: Request) {
  const value = await current(request, true); if (isResponse(value)) return value; const refusedManager = managerRefused(value); if (refusedManager) return refusedManager;
  const limited = readLimit(value, "payroll.advance.read", tenantId(value)); if (limited) return limited;
  const base = scope(value, "authorized_advances"), input = await cursorInput(request, base);
  if (input === null) return payrollError("INVALID_REQUEST", 400, "Advance query is invalid.");
  try {
    const page = await listAuthorizedAdvances(policyPool(), { ...payrollSession(value),
      ...(input.after === undefined ? {} : { afterAdvanceId: input.after }), limit: input.limit });
    return payrollSuccess({ items: page.items.map(projectAdvance),
      next_cursor: nextCursor(base, input.limit, "authorized_advances", page.next_cursor) });
  } catch (error) { return payrollDatabaseError(error); }
}
export async function advanceGET(request: Request, context: Params<{ advanceId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { advanceId } = await context.params;
  if (pathId(advanceId) === null) return payrollError("NOT_FOUND", 404, "The requested advance was not found.");
  const limited = readLimit(value, "payroll.advance.read", tenantId(value)); if (limited) return limited;
  try {
    const result = await getAuthorizedAdvance(policyPool(), { ...payrollSession(value), advanceId });
    return result === null ? payrollError("NOT_FOUND", 404, "The requested advance was not found.") : payrollSuccess(projectAdvance(result));
  } catch (error) { return payrollExactTargetError(error, "The requested advance was not found."); }
}
export async function ownAdvanceCancellationPOST(request: Request, context: Params<{ advanceId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const { advanceId } = await context.params;
  const limited = mutationLimit(value, "payroll.advance.cancel"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseAdvanceCancellation);
  if (pathId(advanceId) === null) return payrollError("NOT_FOUND", 404, "The requested advance was not found.");
  if (idempotencyKey === null || parsed === null) return refusedBody(request, "A valid idempotency key and cancellation body are required.");
  const input = { sessionId: value.session.session.id, advanceId, expectedVersion: parsed.expectedVersion,
    idempotencyKey, ...(parsed.reason === undefined ? {} : { reason: parsed.reason }) };
  try {
    const cancelled = await cancelOwnAdvance(policyPool(), input);
    return payrollSuccess({ id: cancelled.id, version: cancelled.version, status: "accepted", request_id: cancelled.id });
  }
  catch (error) { return payrollExactTargetError(error, "The requested advance was not found."); }
}
export async function advanceRepaymentsPOST(request: Request, context: Params<{ advanceId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const refusedManager = managerRefused(value); if (refusedManager) return refusedManager; const { advanceId } = await context.params;
  const limited = mutationLimit(value, "payroll.repayment.record"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseRepaymentCreate);
  if (pathId(advanceId) === null) return payrollError("NOT_FOUND", 404, "The requested advance was not found.");
  if (idempotencyKey === null || parsed === null) return refusedBody(request, "A valid idempotency key and repayment body are required.");
  try { return payrollSuccess(projectReceipt(await recordAdvanceRepayment(policyPool(), { ...payrollSession(value), advanceId, ...parsed, idempotencyKey })), 201); }
  catch (error) { return payrollExactTargetError(error, "The requested advance was not found."); }
}
export async function advanceRepaymentsGET(request: Request, context: Params<{ advanceId: string }>) {
  const value = await current(request, true); if (isResponse(value)) return value; const { advanceId } = await context.params;
  if (pathId(advanceId) === null) return payrollError("NOT_FOUND", 404, "The requested advance was not found.");
  const limited = readLimit(value, "payroll.repayment.read", tenantId(value)); if (limited) return limited;
  const url = new URL(request.url);
  if (!validRepaymentQuery(url)) return payrollError("INVALID_REQUEST", 400, "Repayment query is invalid.");
  const limit = url.searchParams.has("limit") ? parseLimit(url.searchParams.get("limit")) : 50;
  const after = url.searchParams.get("after_repayment_id");
  if (limit === null || (after !== null && pathId(after) === null)) return payrollError("INVALID_REQUEST", 400, "Repayment query is invalid.");
  try {
    const page = await listAdvanceRepaymentHistory(policyPool(), { ...payrollSession(value), advanceId,
      ...(after === null ? {} : { afterRepaymentId: after }), limit });
    return page === null ? payrollError("NOT_FOUND", 404, "The requested advance was not found.")
      : payrollSuccess({ items: page.items.map(projectRepayment), next_cursor: page.next_cursor });
  } catch (error) { return payrollExactTargetError(error, "The requested advance was not found."); }
}
export async function repaymentReversalPOST(request: Request, context: Params<{ repaymentId: string }>) {
  const value = await current(request); if (isResponse(value)) return value; const refusedManager = managerRefused(value); if (refusedManager) return refusedManager; const { repaymentId } = await context.params;
  const limited = mutationLimit(value, "payroll.repayment.reverse"); if (limited) return limited;
  const idempotencyKey = key(request), parsed = await body(request, parseRepaymentReversal);
  if (pathId(repaymentId) === null) return payrollError("NOT_FOUND", 404, "The requested repayment was not found.");
  if (idempotencyKey === null || parsed === null) return refusedBody(request, "A valid idempotency key and reversal body are required.");
  try { return payrollSuccess(projectReceipt(await reverseAdvanceRepayment(policyPool(), { ...payrollSession(value), repaymentId, ...parsed, idempotencyKey }))); }
  catch (error) { return payrollExactTargetError(error, "The requested repayment was not found."); }
}
