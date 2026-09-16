import { getScheduleDraftIntent } from "@bm/database";
import { requireSameOrigin, uuidString } from "../../../../../../../../lib/api-security";
import { consumeBusinessMutationRateLimit } from "../../../../../../../../lib/business-rate-limit";
import {
  isScheduleJsonRequest,
  parseScheduleOverrideBody,
  readScheduleJson,
  scheduleDatabaseError,
  scheduleError,
  scheduleIdempotencyKey,
  scheduleLocationLabel,
  scheduleRateLimitError,
  schedulingSession
} from "../../../../../../../../lib/scheduling-api";
import {
  applyPersistedScheduleOverride,
  draftScheduleProjection,
  listLocationScheduleAssignmentsForRange,
  SchedulingNotFoundError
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
    operation: "schedule.override.apply"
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
  const body = parseScheduleOverrideBody(await readScheduleJson(request).catch(() => null));
  if (body === null) return scheduleError("INVALID_REQUEST", 400, "Schedule override input is invalid.");
  try {
    const session = schedulingSession(current);
    const { result } = await applyPersistedScheduleOverride(policyPool(), {
      ...session, locationId, scheduleVersionId: scheduleId,
      assignmentId: body.assignment_id, expectedScheduleVersion: body.expected_version,
      startsAt: body.starts_at, endsAt: body.ends_at,
      subjectMembershipId: body.subject_membership_id,
      ...(body.notes === undefined ? {} : { notes: body.notes }),
      idempotencyKey: key
    });
    const draft = await getScheduleDraftIntent(policyPool(), { ...session, scheduleVersionId: scheduleId });
    if (draft === null || draft.locationId !== locationId) throw new SchedulingNotFoundError();
    const assignments = await listLocationScheduleAssignmentsForRange(policyPool(), {
      ...session, locationId, locationLabel: scheduleLocationLabel(current.policy, locationId),
      fromDate: draft.fromDate, throughDate: draft.throughDate
    });
    return Response.json(draftScheduleProjection({
      scheduleVersionId: draft.scheduleVersionId,
      version: result.scheduleVersion,
      state: draft.state,
      fromDate: draft.fromDate,
      throughDate: draft.throughDate
    }, assignments), { headers: { "cache-control": "no-store, private", pragma: "no-cache" } });
  } catch (error) {
    return scheduleDatabaseError(error);
  }
}
