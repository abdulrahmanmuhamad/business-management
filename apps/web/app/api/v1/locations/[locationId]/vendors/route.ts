import { parsePermanentVendorCreate } from "@bm/domain";
import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { consumeBusinessMutationRateLimit } from "../../../../../../lib/business-rate-limit";
import { createPermanentVendorApplication, listPermanentVendorsApplication, operationsSession } from "../../../../../../lib/operations";
import { isOperationsJsonRequest, operationsAuthorityVersion, operationsError, operationsIdempotencyKey, operationsLocationAllowed,
  operationsRateLimitError, parseOperationsLimit, permanentVendorDatabaseError, readOperationsJson } from "../../../../../../lib/operations-api";
import { encodePermanentVendorCursor, parsePermanentVendorCursor, permanentVendorCursorSecret,
  type PermanentVendorCursorScope } from "../../../../../../lib/permanent-vendor-cursor";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

const PRIVATE_HEADERS = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export async function POST(request: Request, context: { params: Promise<{ locationId: string }> }) {
  if (!requireSameOrigin(request)) return operationsError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return operationsError("UNAUTHENTICATED", 401, "Authentication is required.");
  if (current.policy.tenantId === undefined) return operationsError("NOT_FOUND", 404, "The requested vendor scope was not found.");
  const rate = consumeBusinessMutationRateLimit({ actorUserId: current.session.user.id,
    tenantId: current.policy.tenantId, operation: "operations.vendor.create" });
  if (!rate.allowed) return operationsRateLimitError(rate.retryAfterSeconds);
  const { locationId } = await context.params;
  if (uuidString(locationId) === null || !operationsLocationAllowed(current.policy, locationId)) return operationsError("NOT_FOUND", 404, "The requested vendor scope was not found.");
  const key = operationsIdempotencyKey(request);
  if (key === null || !isOperationsJsonRequest(request)) return operationsError("INVALID_REQUEST", 400, "A valid idempotency key and JSON content type are required.");
  let json: unknown;
  try { json = await readOperationsJson(request); }
  catch { return operationsError("INVALID_REQUEST", 400, "Vendor JSON is malformed or too large."); }
  const body = parsePermanentVendorCreate(json);
  if (body === null || !body.locationIds.includes(locationId)) return operationsError("INVALID_FIELDS", 422, "Vendor fields are not valid.");
  try {
    const result = await createPermanentVendorApplication(policyPool(), { ...operationsSession(current),
      pathLocationId: locationId, name: body.name, locationIds: body.locationIds, idempotencyKey: key });
    return Response.json(result, { status: 201, headers: PRIVATE_HEADERS });
  } catch (error) { return permanentVendorDatabaseError(error); }
}

export async function GET(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const current = await authenticatedContext();
  if (current === null) return operationsError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId } = await context.params;
  if (uuidString(locationId) === null || current.policy.tenantId === undefined || !operationsLocationAllowed(current.policy, locationId)) return operationsError("NOT_FOUND", 404, "The requested vendor scope was not found.");
  const url = new URL(request.url), allowed = ["cursor", "limit"];
  if ([...url.searchParams.keys()].some((key) => !allowed.includes(key)) ||
      allowed.some((key) => url.searchParams.getAll(key).length > 1)) return operationsError("INVALID_REQUEST", 400, "Vendor query is invalid.");
  const requestedLimit = url.searchParams.has("limit") ? parseOperationsLimit(url.searchParams.get("limit")) : null;
  if (url.searchParams.has("limit") && requestedLimit === null) return operationsError("INVALID_REQUEST", 400, "Vendor query is invalid.");
  const scope: PermanentVendorCursorScope = { actorUserId: current.session.user.id,
    sessionId: current.session.session.id, tenantId: current.policy.tenantId, locationId,
    supportGrantId: current.policy.supportGrantId ?? null,
    authorityVersion: operationsAuthorityVersion(current.policy, "permanent-vendor:v1") };
  try {
    const secret = permanentVendorCursorSecret(), cursorValue = url.searchParams.get("cursor");
    const cursor = cursorValue === null ? null : parsePermanentVendorCursor(cursorValue, secret, scope);
    if (cursorValue !== null && cursor === null) return operationsError("INVALID_REQUEST", 400, "Vendor cursor is invalid.");
    if (cursor?.authorityChanged) return operationsError("STATE_CONFLICT", 409, "Vendor authority changed. Restart pagination.");
    const limit = cursor?.limit ?? requestedLimit ?? 50;
    if (cursor !== null && requestedLimit !== null && requestedLimit !== cursor.limit) return operationsError("INVALID_REQUEST", 400, "Vendor cursor limit cannot change.");
    const result = await listPermanentVendorsApplication(policyPool(), { ...operationsSession(current),
      pathLocationId: locationId, limit, ...(cursor === null ? {} : { afterVendorId: cursor.lastVendorId }) });
    const nextCursor = result.foundation.nextVendorId === null ? null : encodePermanentVendorCursor(secret, scope,
      { limit, lastVendorId: result.foundation.nextVendorId });
    return Response.json(result.project(nextCursor), { headers: PRIVATE_HEADERS });
  } catch (error) { return permanentVendorDatabaseError(error); }
}
