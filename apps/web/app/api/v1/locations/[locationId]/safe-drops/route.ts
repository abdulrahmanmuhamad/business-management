import { entryFor, entryForRefused } from "../../../../../../lib/entry-for";
import { isSafeDropBusinessDate, parseSafeDropCreate, safeDropFieldProblems } from "@bm/domain";
import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { consumeBusinessMutationRateLimit } from "../../../../../../lib/business-rate-limit";
import {
  createSafeDropApplication,
  listSafeDropsApplication,
  operationsSession
} from "../../../../../../lib/operations";
import {
  isOperationsJsonRequest,
  operationsDatabaseError,
  largeAmountConfirmed,
  operationsError,
  operationsFieldsError,
  operationsRateLimitError,
  parseOperationStatus,
  parseSafeDropLimit,
  readOperationsJson,
  safeDropIdempotencyKey
} from "../../../../../../lib/operations-api";
import {
  encodeSafeDropCursor,
  parseSafeDropCursor,
  safeDropCursorMatchesPage,
  safeDropCursorSecret,
  type SafeDropCursorScope
} from "../../../../../../lib/safe-drop-cursor";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

const PRIVATE_HEADERS = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export async function POST(request: Request, context: { params: Promise<{ locationId: string }> }) {
  if (!requireSameOrigin(request)) {
    return operationsError("FORBIDDEN", 403, "Request origin is not authorized.");
  }
  const current = await authenticatedContext();
  if (current === null) return operationsError("UNAUTHENTICATED", 401, "Authentication is required.");
  if (current.policy.tenantId === undefined) {
    return operationsError("NOT_FOUND", 404, "The requested Safe Drop scope was not found.");
  }
  const rateLimit = consumeBusinessMutationRateLimit({
    actorUserId: current.session.user.id,
    tenantId: current.policy.tenantId,
    operation: "operations.safe_drop.create"
  });
  if (!rateLimit.allowed) return operationsRateLimitError(rateLimit.retryAfterSeconds);
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) {
    return operationsError("NOT_FOUND", 404, "The requested Safe Drop scope was not found.");
  }
  const key = safeDropIdempotencyKey(request);
  if (key === null || !isOperationsJsonRequest(request)) {
    return operationsError("INVALID_REQUEST", 400, "A valid idempotency key and JSON content type are required.");
  }
  const raw = await readOperationsJson(request).catch(() => null);
  const body = parseSafeDropCreate(raw);
  if (body === null) return operationsFieldsError("INVALID_REQUEST", 400, "Safe Drop input is invalid.", safeDropFieldProblems(raw));
  const forEmployee = entryFor(request);
  if (forEmployee === null) return operationsError("INVALID_REQUEST", 400, "Choose who this is for again.");
  try {
    const result = await createSafeDropApplication(policyPool(), {
      ...operationsSession(current), ...largeAmountFlag(request, current), locationId, body, ...(forEmployee === undefined ? {} : { forEmployee }), idempotencyKey: key
    });
    return Response.json(result, { status: 201, headers: PRIVATE_HEADERS });
  } catch (error) {
    if (entryForRefused(error)) return operationsError("FORBIDDEN", 403, "You can’t enter work for this person. Ask the owner.");
    return operationsDatabaseError(error, "create");
  }
}

export async function GET(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const current = await authenticatedContext();
  if (current === null) return operationsError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId } = await context.params;
  if (uuidString(locationId) === null || current.policy.tenantId === undefined) {
    return operationsError("NOT_FOUND", 404, "The requested Safe Drop scope was not found.");
  }
  const url = new URL(request.url);
  const allowed = ["business_date", "cursor", "limit", "status"];
  if ([...url.searchParams.keys()].some((key) => !allowed.includes(key)) ||
      allowed.some((key) => url.searchParams.getAll(key).length > 1)) {
    return operationsError("INVALID_REQUEST", 400, "Safe Drop query is invalid.");
  }
  const businessDate = url.searchParams.get("business_date");
  if (!isSafeDropBusinessDate(businessDate)) {
    return operationsError("INVALID_REQUEST", 400, "A valid business_date is required.");
  }
  const status = parseOperationStatus(url.searchParams.get("status"));
  if (status === null) return operationsError("INVALID_REQUEST", 400, "Safe Drop status is invalid.");
  const requestedLimit = url.searchParams.has("limit")
    ? parseSafeDropLimit(url.searchParams.get("limit")) : null;
  if (url.searchParams.has("limit") && requestedLimit === null) {
    return operationsError("INVALID_REQUEST", 400, "Safe Drop query is invalid.");
  }
  try {
    const secret = safeDropCursorSecret();
    const scope: SafeDropCursorScope = {
      actorUserId: current.session.user.id,
      sessionId: current.session.session.id,
      tenantId: current.policy.tenantId,
      locationId,
      supportGrantId: current.policy.supportGrantId ?? null,
      businessDate,
      status
    };
    const cursorValue = url.searchParams.get("cursor");
    const cursor = cursorValue === null ? null : parseSafeDropCursor(cursorValue, secret, scope);
    if (cursorValue !== null && cursor === null) {
      return operationsError("INVALID_REQUEST", 400, "Safe Drop cursor is invalid.");
    }
    const limit = cursor?.limit ?? requestedLimit ?? 50;
    if (cursor !== null && requestedLimit !== null && requestedLimit !== cursor.limit) {
      return operationsError("INVALID_REQUEST", 400, "Safe Drop cursor limit cannot change.");
    }
    const result = await listSafeDropsApplication(policyPool(), {
      ...operationsSession(current), locationId, businessDate, status, limit,
      ...(cursor === null ? {} : {
        continuation: { snapshotId: cursor.snapshotId, asOf: cursor.asOf, after: cursor.after }
      })
    });
    if (cursor !== null && !safeDropCursorMatchesPage(cursor, result.foundation)) {
      return operationsError("STATE_CONFLICT", 409, "The Safe Drop snapshot changed. Restart pagination.");
    }
    const nextCursor = result.foundation.nextKey === null ? null : encodeSafeDropCursor(secret, scope, {
      snapshotId: result.foundation.snapshotId,
      asOf: result.foundation.asOf,
      limit,
      after: result.foundation.nextKey
    });
    return Response.json(result.project(nextCursor), { headers: PRIVATE_HEADERS });
  } catch (error) {
    return operationsDatabaseError(error, "list");
  }
}

function largeAmountFlag(request: Request, current: { policy: { membership?: { role?: string } } }) {
  return largeAmountConfirmed(request, current.policy.membership?.role) ? { largeAmountConfirmed: true as const } : {};
}
