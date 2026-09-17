import { randomUUID } from "node:crypto";
import { revokeTemporaryCoverageGrantForSubject } from "@bm/database";
import { requireSameOrigin, uuidString } from "../../../../../../../../lib/api-security";
import { consumeBusinessMutationRateLimit } from "../../../../../../../../lib/business-rate-limit";
import {
  coverageDatabaseError,
  coverageRevocationReason,
  isScheduleJsonRequest,
  parseCoverageRevokeBody,
  readScheduleJson,
  scheduleError,
  scheduleIdempotencyKey,
  scheduleRateLimitError,
  schedulingSession
} from "../../../../../../../../lib/scheduling-api";
import { authenticatedContext, policyPool } from "../../../../../../../../lib/server-context";
import { projectCoverageMutationReceipt } from "../../../../../../../../lib/workforce-access";

export async function POST(
  request: Request,
  context: { params: Promise<{ locationId: string; grantId: string }> }
) {
  if (!requireSameOrigin(request)) return scheduleError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return scheduleError("UNAUTHENTICATED", 401, "Authentication is required.");
  if (current.policy.tenantId === undefined) {
    return scheduleError("NOT_FOUND", 404, "The requested coverage scope was not found.");
  }
  const rateLimit = consumeBusinessMutationRateLimit({
    actorUserId: current.session.user.id,
    tenantId: current.policy.tenantId,
    operation: "schedule.coverage.revoke"
  });
  if (!rateLimit.allowed) return scheduleRateLimitError(rateLimit.retryAfterSeconds);
  const { locationId, grantId } = await context.params;
  if (uuidString(locationId) === null || uuidString(grantId) === null) {
    return scheduleError("NOT_FOUND", 404, "The requested coverage scope was not found.");
  }
  const key = scheduleIdempotencyKey(request);
  if (key === null || !isScheduleJsonRequest(request)) {
    return scheduleError("INVALID_REQUEST", 400, "A valid idempotency key and JSON content type are required.");
  }
  const body = parseCoverageRevokeBody(await readScheduleJson(request).catch(() => null));
  if (body === null) return scheduleError("INVALID_REQUEST", 400, "Coverage revocation input is invalid.");
  const reason = coverageRevocationReason(body);
  if (reason === null) {
    return scheduleError("INVALID_FIELDS", 422, "Coverage revocation notes are not semantically valid.");
  }
  try {
    const result = await revokeTemporaryCoverageGrantForSubject(policyPool(), {
      ...schedulingSession(current),
      locationId,
      temporaryCoverageGrantId: grantId,
      expectedVersion: body.expected_version,
      reason,
      idempotencyKey: key
    });
    return Response.json(projectCoverageMutationReceipt(result, "cancelled", randomUUID()), {
      headers: { "cache-control": "no-store, private", pragma: "no-cache" }
    });
  } catch (error) {
    return coverageDatabaseError(error);
  }
}
