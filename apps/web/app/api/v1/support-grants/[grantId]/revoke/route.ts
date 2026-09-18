import { revokeSupportGrant } from "@bm/database";
import { consumeBusinessMutationRateLimit } from "../../../../../../lib/business-rate-limit";
import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";
import {
  isSupportJsonRequest,
  parseSupportCancellationBody,
  readSupportJson,
  supportDatabaseError,
  supportError,
  supportIdempotencyKey,
  supportRateLimitError
} from "../../../../../../lib/support-api";

export async function POST(request: Request, context: { params: Promise<{ grantId: string }> }) {
  if (!requireSameOrigin(request)) {
    return supportError("FORBIDDEN", 403, "Same-origin support revocation required.");
  }
  if (!isSupportJsonRequest(request)) {
    return supportError("INVALID_REQUEST", 400, "A JSON support cancellation is required.");
  }
  const current = await authenticatedContext();
  if (current === null) {
    return supportError("UNAUTHENTICATED", 401, "Authentication is required.");
  }
  if (current.policy.tenantId === undefined) {
    return supportError("NOT_FOUND", 404, "The support grant was not found.");
  }
  const { grantId } = await context.params;
  const commandKey = supportIdempotencyKey(request);
  let value: unknown;
  try {
    value = await readSupportJson(request);
  } catch {
    return supportError("INVALID_REQUEST", 400, "The support cancellation body is invalid.");
  }
  const body = parseSupportCancellationBody(value);
  if (uuidString(grantId) === null || commandKey === null || body === null) {
    return supportError("INVALID_REQUEST", 400, "The support cancellation is invalid.");
  }
  const rateLimit = consumeBusinessMutationRateLimit({
    actorUserId: current.session.user.id,
    tenantId: current.policy.tenantId,
    operation: "support.revoke"
  });
  if (!rateLimit.allowed) return supportRateLimitError(rateLimit.retryAfterSeconds);

  try {
    const result = await revokeSupportGrant(policyPool(), {
      sessionId: current.session.session.id,
      grantId,
      expectedVersion: body.expected_version,
      ...(body.notes === undefined ? {} : { notes: body.notes }),
      idempotencyKey: commandKey
    });
    return Response.json(result, {
      headers: { "cache-control": "no-store, private", pragma: "no-cache" }
    });
  } catch (error) {
    return supportDatabaseError(error);
  }
}
