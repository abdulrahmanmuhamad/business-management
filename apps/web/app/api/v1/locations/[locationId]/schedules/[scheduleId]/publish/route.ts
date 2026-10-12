import { requireSameOrigin, uuidString } from "../../../../../../../../lib/api-security";
import { consumeBusinessMutationRateLimit } from "../../../../../../../../lib/business-rate-limit";
import {
  isScheduleJsonRequest,
  parsePublishScheduleBody,
  readScheduleJson,
  scheduleDatabaseError,
  scheduleError,
  scheduleIdempotencyKey,
  scheduleLocationLabel,
  scheduleRateLimitError,
  schedulingSession
} from "../../../../../../../../lib/scheduling-api";
import {
  draftScheduleProjection,
  projectScheduleAssignments,
  publishPersistedSchedule
} from "../../../../../../../../lib/scheduling";
import { authenticatedContext, policyPool } from "../../../../../../../../lib/server-context";

export async function POST(
  request: Request,
  context: { params: Promise<{ locationId: string; scheduleId: string }> }
) {
  if (!requireSameOrigin(request)) return scheduleError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return scheduleError("UNAUTHENTICATED", 401, "Authentication is required.");
  if (current.policy.tenantId === undefined) {
    return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
  }
  const rateLimit = consumeBusinessMutationRateLimit({
    actorUserId: current.session.user.id,
    tenantId: current.policy.tenantId,
    operation: "schedule.publish"
  });
  if (!rateLimit.allowed) return scheduleRateLimitError(rateLimit.retryAfterSeconds);
  const { locationId, scheduleId } = await context.params;
  if (uuidString(locationId) === null || uuidString(scheduleId) === null) {
    return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
  }
  const key = scheduleIdempotencyKey(request);
  if (key === null || !isScheduleJsonRequest(request)) {
    return scheduleError("INVALID_REQUEST", 400, "A valid idempotency key and JSON content type are required.");
  }
  const body = parsePublishScheduleBody(await readScheduleJson(request).catch(() => null));
  if (body === null) return scheduleError("INVALID_REQUEST", 400, "Schedule publication input is invalid.");
  try {
    const session = schedulingSession(current);
    const { prepared, published } = await publishPersistedSchedule(policyPool(), {
      ...session, locationId, scheduleVersionId: scheduleId,
      expectedScheduleVersion: body.expected_version,
      reviewedPublishedScheduleVersion: body.reviewed_published_schedule_version,
      acknowledgedOverrideIds: body.acknowledged_override_ids,
      idempotencyKey: key
    });
    const assignments = await projectScheduleAssignments(policyPool(), {
      ...session, locationId, locationLabel: scheduleLocationLabel(current.policy, locationId),
      scheduleVersionId: scheduleId, assignmentIds: published.assignmentIds
    });
    return Response.json(draftScheduleProjection({
      scheduleVersionId: published.scheduleVersionId,
      version: published.version,
      state: published.status,
      fromDate: prepared.draft.fromDate,
      throughDate: prepared.draft.throughDate
    }, assignments), { headers: { "cache-control": "no-store, private", pragma: "no-cache" } });
  } catch (error) {
    return scheduleDatabaseError(error);
  }
}
