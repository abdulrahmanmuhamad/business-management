import { requireSameOriginRead, uuidString } from "../../../../../../../../lib/api-security";
import { consumeBusinessReadRateLimit } from "../../../../../../../../lib/business-rate-limit";
import { listSafeDropRevisionsApplication, operationsSession } from "../../../../../../../../lib/operations";
import { operationsAuthorityVersion, operationsDatabaseError, operationsError,
  operationsRateLimitError, parseOperationsLimit } from "../../../../../../../../lib/operations-api";
import { encodeSafeDropRevisionCursor, parseSafeDropRevisionCursor,
  safeDropRevisionCursorSecret, type SafeDropRevisionCursorScope
} from "../../../../../../../../lib/safe-drop-revision-cursor";
import { authenticatedContext, policyPool } from "../../../../../../../../lib/server-context";

const PRIVATE_HEADERS = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export async function GET(request: Request, context: { params: Promise<{ locationId: string; recordId: string }> }) {
  if (!requireSameOriginRead(request)) return operationsError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return operationsError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId, recordId } = await context.params;
  if (uuidString(locationId) === null || uuidString(recordId) === null || current.policy.tenantId === undefined) {
    return operationsError("NOT_FOUND", 404, "The Safe Drop was not found.");
  }
  const rate = consumeBusinessReadRateLimit({ actorUserId: current.session.user.id,
    tenantId: current.policy.tenantId, sessionId: current.session.session.id,
    supportGrantId: current.policy.supportGrantId ?? null, locationId,
    operation: "operations.safe_drop.revisions.read" });
  if (!rate.allowed) return operationsRateLimitError(rate.retryAfterSeconds);
  const url = new URL(request.url), allowed = ["cursor", "limit"];
  if ([...url.searchParams.keys()].some((key) => !allowed.includes(key)) ||
      allowed.some((key) => url.searchParams.getAll(key).length > 1)) {
    return operationsError("INVALID_REQUEST", 400, "Safe Drop revision query is invalid.");
  }
  const requestedLimit = url.searchParams.has("limit") ? parseOperationsLimit(url.searchParams.get("limit")) : null;
  if (url.searchParams.has("limit") && requestedLimit === null) {
    return operationsError("INVALID_REQUEST", 400, "Safe Drop revision query is invalid.");
  }
  const scope: SafeDropRevisionCursorScope = { actorUserId: current.session.user.id,
    sessionId: current.session.session.id, tenantId: current.policy.tenantId, locationId, recordId,
    supportGrantId: current.policy.supportGrantId ?? null,
    authorityVersion: operationsAuthorityVersion(current.policy, "safe-drop-revisions:v1") };
  try {
    const secret = safeDropRevisionCursorSecret(), cursorValue = url.searchParams.get("cursor");
    const cursor = cursorValue === null ? null : parseSafeDropRevisionCursor(cursorValue, secret, scope);
    if (cursorValue !== null && cursor === null) {
      return operationsError("INVALID_REQUEST", 400, "Safe Drop revision cursor is invalid.");
    }
    if (cursor?.authorityChanged) {
      return operationsError("STATE_CONFLICT", 409, "Safe Drop authority changed. Restart pagination.");
    }
    const limit = cursor?.limit ?? requestedLimit ?? 50;
    if (cursor !== null && requestedLimit !== null && requestedLimit !== cursor.limit) {
      return operationsError("INVALID_REQUEST", 400, "Safe Drop revision cursor limit cannot change.");
    }
    const result = await listSafeDropRevisionsApplication(policyPool(), {
      ...operationsSession(current), locationId, recordId, limit,
      ...(cursor === null ? {} : { afterRevisionNumber: cursor.afterRevisionNumber })
    });
    if (result === null) return operationsError("NOT_FOUND", 404, "The Safe Drop was not found.");
    const nextCursor = result.foundation.nextRevisionNumber === null ? null :
      encodeSafeDropRevisionCursor(secret, scope, {
        limit, afterRevisionNumber: result.foundation.nextRevisionNumber
      });
    return Response.json(result.project(nextCursor), { headers: PRIVATE_HEADERS });
  } catch (error) { return operationsDatabaseError(error, "history"); }
}
