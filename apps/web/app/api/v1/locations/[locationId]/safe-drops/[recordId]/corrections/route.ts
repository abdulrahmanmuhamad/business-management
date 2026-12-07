import { parseSafeDropCorrection, safeDropFieldProblems } from "@bm/domain";
import { requireSameOrigin, uuidString } from "../../../../../../../../lib/api-security";
import { consumeBusinessMutationRateLimit } from "../../../../../../../../lib/business-rate-limit";
import { correctSafeDropApplication, operationsSession } from "../../../../../../../../lib/operations";
import { isOperationsJsonRequest, operationsDatabaseError, largeAmountConfirmed,
  operationsError, operationsFieldsError,
  operationsIdempotencyKey, operationsRateLimitError,
  readOperationsJson } from "../../../../../../../../lib/operations-api";
import { authenticatedContext, policyPool } from "../../../../../../../../lib/server-context";

const PRIVATE_HEADERS = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export async function POST(request: Request, context: { params: Promise<{ locationId: string; recordId: string }> }) {
  if (!requireSameOrigin(request)) return operationsError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return operationsError("UNAUTHENTICATED", 401, "Authentication is required.");
  if (current.policy.tenantId === undefined) return operationsError("NOT_FOUND", 404, "The Safe Drop was not found.");
  const rate = consumeBusinessMutationRateLimit({ actorUserId: current.session.user.id,
    tenantId: current.policy.tenantId, operation: "operations.safe_drop.correct" });
  if (!rate.allowed) return operationsRateLimitError(rate.retryAfterSeconds);
  const { locationId, recordId } = await context.params;
  if (uuidString(locationId) === null || uuidString(recordId) === null) {
    return operationsError("NOT_FOUND", 404, "The Safe Drop was not found.");
  }
  const key = operationsIdempotencyKey(request);
  if (key === null || !isOperationsJsonRequest(request)) {
    return operationsError("INVALID_REQUEST", 400, "A valid idempotency key and JSON content type are required.");
  }
  let json: unknown;
  try { json = await readOperationsJson(request); }
  catch { return operationsError("INVALID_REQUEST", 400, "Safe Drop JSON is malformed or too large."); }
  const body = parseSafeDropCorrection(json);
  if (body === null) return operationsFieldsError("INVALID_FIELDS", 422, "Safe Drop fields are not valid.", safeDropFieldProblems(json));
  try {
    const result = await correctSafeDropApplication(policyPool(), {
      ...operationsSession(current), locationId, recordId, body, idempotencyKey: key, ...largeAmountFlag(request, current)
    });
    return Response.json(result, { headers: PRIVATE_HEADERS });
  } catch (error) { return operationsDatabaseError(error, "correct"); }
}

function largeAmountFlag(request: Request, current: { policy: { membership?: { role?: string } } }) {
  return largeAmountConfirmed(request, current.policy.membership?.role) ? { largeAmountConfirmed: true as const } : {};
}
