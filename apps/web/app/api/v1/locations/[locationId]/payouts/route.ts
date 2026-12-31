import { entryFor, entryForRefused } from "../../../../../../lib/entry-for";
import { isSafeDropBusinessDate, parsePayoutCreate, payoutFieldProblems } from "@bm/domain";
import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { consumeBusinessMutationRateLimit } from "../../../../../../lib/business-rate-limit";
import { createPayoutApplication, listPayoutsApplication, operationsSession } from "../../../../../../lib/operations";
import { isOperationsJsonRequest, operationsAuthorityVersion, largeAmountConfirmed,
  operationsError, operationsFieldsError, operationsIdempotencyKey,
  operationsRateLimitError, parseOperationStatus, parseOperationsLimit, payoutDatabaseError,
  readOperationsJson } from "../../../../../../lib/operations-api";
import { encodePayoutCursor, parsePayoutCursor, payoutCursorSecret, type PayoutCursorScope } from "../../../../../../lib/payout-cursor";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

const PRIVATE_HEADERS = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export async function POST(request: Request, context: { params: Promise<{ locationId: string }> }) {
  if (!requireSameOrigin(request)) return operationsError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return operationsError("UNAUTHENTICATED", 401, "Authentication is required.");
  if (current.policy.tenantId === undefined) return operationsError("NOT_FOUND", 404, "The requested payout scope was not found.");
  const rate = consumeBusinessMutationRateLimit({ actorUserId: current.session.user.id,
    tenantId: current.policy.tenantId, operation: "operations.payout.create" });
  if (!rate.allowed) return operationsRateLimitError(rate.retryAfterSeconds);
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return operationsError("NOT_FOUND", 404, "The requested payout scope was not found.");
  const key = operationsIdempotencyKey(request);
  if (key === null || !isOperationsJsonRequest(request)) {
    return operationsError("INVALID_REQUEST", 400, "A valid idempotency key and JSON content type are required.");
  }
  let json: unknown;
  try { json = await readOperationsJson(request); }
  catch { return operationsError("INVALID_REQUEST", 400, "Payout JSON is malformed or too large."); }
  const body = parsePayoutCreate(json);
  if (body === null) return operationsFieldsError("INVALID_FIELDS", 422, "Payout fields are not valid.", payoutFieldProblems(json));
  // Audit FIN-A (migration 195): an employee payment is recorded once, for a pay period, by the pay command
  // (POST /api/v1/locations/:id/pay-employee here, or Team Pay), never as a bare payout.
  if (body.purpose === "Payroll") {
    return operationsError("INVALID_FIELDS", 422, "Record an employee payment with its pay period (Employee payment on Operations, or Team Pay).");
  }
  const forEmployee = entryFor(request);
  if (forEmployee === null) return operationsError("INVALID_REQUEST", 400, "Choose who this is for again.");
  try {
    const result = await createPayoutApplication(policyPool(), { ...operationsSession(current), ...largeAmountFlag(request, current), locationId,
      body, ...(forEmployee === undefined ? {} : { forEmployee }), idempotencyKey: key });
    return Response.json(result, { status: 201, headers: PRIVATE_HEADERS });
  } catch (error) {
    if (entryForRefused(error)) return operationsError("FORBIDDEN", 403, "You can’t enter work for this person. Ask the owner.");
    return payoutDatabaseError(error, "create");
  }
}

export async function GET(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const current = await authenticatedContext();
  if (current === null) return operationsError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId } = await context.params;
  if (uuidString(locationId) === null || current.policy.tenantId === undefined) {
    return operationsError("NOT_FOUND", 404, "The requested payout scope was not found.");
  }
  const url = new URL(request.url), allowed = ["business_date", "cursor", "limit", "status"];
  if ([...url.searchParams.keys()].some((key) => !allowed.includes(key)) ||
      allowed.some((key) => url.searchParams.getAll(key).length > 1)) {
    return operationsError("INVALID_REQUEST", 400, "Payout query is invalid.");
  }
  const businessDate = url.searchParams.get("business_date");
  if (!isSafeDropBusinessDate(businessDate)) return operationsError("INVALID_REQUEST", 400, "A valid business_date is required.");
  const status = parseOperationStatus(url.searchParams.get("status"));
  if (status === null) return operationsError("INVALID_REQUEST", 400, "Payout status is invalid.");
  const requestedLimit = url.searchParams.has("limit") ? parseOperationsLimit(url.searchParams.get("limit")) : null;
  if (url.searchParams.has("limit") && requestedLimit === null) return operationsError("INVALID_REQUEST", 400, "Payout query is invalid.");
  const authority = (domain: string) => operationsAuthorityVersion(current.policy, domain);
  const scope: PayoutCursorScope = { actorUserId: current.session.user.id, sessionId: current.session.session.id,
    tenantId: current.policy.tenantId, locationId, supportGrantId: current.policy.supportGrantId ?? null,
    businessDate, status, operationsAuthority: authority("payout:operations:v1"),
    payrollAuthority: authority("payout:payroll:v1"), employeeAuthority: authority("payout:employee:v1") };
  try {
    const secret = payoutCursorSecret(), cursorValue = url.searchParams.get("cursor");
    const cursor = cursorValue === null ? null : parsePayoutCursor(cursorValue, secret, scope);
    if (cursorValue !== null && cursor === null) return operationsError("INVALID_REQUEST", 400, "Payout cursor is invalid.");
    if (cursor?.authorityChanged) return operationsError("STATE_CONFLICT", 409, "Payout authority changed. Restart pagination.");
    const limit = cursor?.limit ?? requestedLimit ?? 50;
    if (cursor !== null && requestedLimit !== null && requestedLimit !== cursor.limit) {
      return operationsError("INVALID_REQUEST", 400, "Payout cursor limit cannot change.");
    }
    const result = await listPayoutsApplication(policyPool(), { ...operationsSession(current), locationId,
      businessDate, status, limit, ...(cursor === null ? {} : { continuation: { snapshotId: cursor.snapshotId,
        asOf: cursor.asOf, after: cursor.after } }) });
    const nextCursor = result.foundation.nextKey === null ? null : encodePayoutCursor(secret, scope, {
      snapshotId: result.foundation.snapshotId, asOf: result.foundation.asOf, limit, after: result.foundation.nextKey });
    return Response.json(result.project(nextCursor), { headers: PRIVATE_HEADERS });
  } catch (error) { return payoutDatabaseError(error, "list"); }
}

function largeAmountFlag(request: Request, current: { policy: { membership?: { role?: string } } }) {
  return largeAmountConfirmed(request, current.policy.membership?.role) ? { largeAmountConfirmed: true as const } : {};
}
