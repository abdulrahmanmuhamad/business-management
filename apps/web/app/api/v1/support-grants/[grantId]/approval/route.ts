import { approveOrExtendSupportGrant } from "@bm/database";
import { consumeBusinessMutationRateLimit } from "../../../../../../lib/business-rate-limit";
import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";
import {
  isSupportJsonRequest,
  parseSupportApprovalBody,
  readSupportJson,
  supportDatabaseError,
  supportError,
  supportIdempotencyKey,
  supportRateLimitError
} from "../../../../../../lib/support-api";

export async function POST(request: Request, context: { params: Promise<{ grantId: string }> }) {
  if (!requireSameOrigin(request)) {
    return supportError("FORBIDDEN", 403, "Same-origin support approval required.");
  }
  if (!isSupportJsonRequest(request)) {
    return supportError("INVALID_REQUEST", 400, "A JSON support approval is required.");
  }
  const current = await authenticatedContext();
  if (current === null) {
    return supportError("UNAUTHENTICATED", 401, "Authentication is required.");
  }
  if (current.policy.tenantId === undefined || current.policy.supportGrantId !== undefined) {
    return supportError("FORBIDDEN", 403, "Independent business-owner authority is required.");
  }
  const { grantId } = await context.params;
  const commandKey = supportIdempotencyKey(request);
  let value: unknown;
  try {
    value = await readSupportJson(request);
  } catch {
    return supportError("INVALID_REQUEST", 400, "The support approval body is invalid.");
  }
  const body = parseSupportApprovalBody(value);
  if (uuidString(grantId) === null || commandKey === null || body === null) {
    return supportError("INVALID_REQUEST", 400, "The support approval is invalid.");
  }
  const rateLimit = consumeBusinessMutationRateLimit({
    actorUserId: current.session.user.id,
    tenantId: current.policy.tenantId,
    operation: "support.approve_or_extend"
  });
  if (!rateLimit.allowed) return supportRateLimitError(rateLimit.retryAfterSeconds);

  try {
    const result = await approveOrExtendSupportGrant(policyPool(), {
      sessionId: current.session.session.id,
      grantId,
      expectedVersion: body.expected_version,
      startsAt: body.starts_at,
      endsAt: body.ends_at,
      actions: body.actions,
      fields: body.fields,
      mode: body.mode,
      recordTypes: body.record_types,
      idempotencyKey: commandKey
    });
    return Response.json(result, {
      headers: { "cache-control": "no-store, private", pragma: "no-cache" }
    });
  } catch (error) {
    return supportDatabaseError(error);
  }
}
