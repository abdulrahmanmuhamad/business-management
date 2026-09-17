import { requestSupportGrant, resolveSupportRequestTenant } from "@bm/database";
import { consumeBusinessMutationRateLimit } from "../../../../lib/business-rate-limit";
import { requireSameOrigin } from "../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";
import {
  isSupportJsonRequest,
  parseSupportRequestBody,
  readSupportJson,
  supportDatabaseError,
  supportError,
  supportIdempotencyKey,
  supportRateLimitError
} from "../../../../lib/support-api";

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) {
    return supportError("FORBIDDEN", 403, "Same-origin support request required.");
  }
  if (!isSupportJsonRequest(request)) {
    return supportError("INVALID_REQUEST", 400, "A JSON support request is required.");
  }
  const current = await authenticatedContext();
  if (current === null) {
    return supportError("UNAUTHENTICATED", 401, "Authentication is required.");
  }
  if (!current.policy.platformAdministrator || current.policy.supportGrantId !== undefined) {
    return supportError("FORBIDDEN", 403, "An active platform administrator is required.");
  }
  const commandKey = supportIdempotencyKey(request);
  let value: unknown;
  try {
    value = await readSupportJson(request);
  } catch {
    return supportError("INVALID_REQUEST", 400, "The support request body is invalid.");
  }
  const body = parseSupportRequestBody(value);
  if (commandKey === null || body === null) {
    return supportError("INVALID_REQUEST", 400, "The support request is invalid.");
  }
  let tenantId: string;
  try {
    tenantId = await resolveSupportRequestTenant(policyPool(), {
      sessionId: current.session.session.id,
      locationIds: body.location_ids
    });
  } catch (error) {
    return supportDatabaseError(error);
  }
  const rateLimit = consumeBusinessMutationRateLimit({
    actorUserId: current.session.user.id,
    tenantId,
    operation: "support.request"
  });
  if (!rateLimit.allowed) return supportRateLimitError(rateLimit.retryAfterSeconds);

  try {
    const result = await requestSupportGrant(policyPool(), {
      sessionId: current.session.session.id,
      administratorId: body.administrator_id,
      locationIds: body.location_ids,
      actions: body.actions,
      fields: body.fields,
      startsAt: body.starts_at,
      endsAt: body.ends_at,
      ...(body.notes === undefined ? {} : { notes: body.notes }),
      mode: body.mode,
      recordTypes: body.record_types,
      idempotencyKey: commandKey
    });
    return Response.json(result, {
      status: 200,
      headers: { "cache-control": "no-store, private", pragma: "no-cache" }
    });
  } catch (error) {
    return supportDatabaseError(error);
  }
}
