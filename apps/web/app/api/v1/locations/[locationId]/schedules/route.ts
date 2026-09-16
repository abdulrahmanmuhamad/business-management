import { createScheduleDraftIntent } from "@bm/database";
import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { consumeBusinessMutationRateLimit } from "../../../../../../lib/business-rate-limit";
import {
  isScheduleJsonRequest,
  parseScheduleDraftBody,
  readScheduleJson,
  scheduleDatabaseError,
  scheduleError,
  scheduleIdempotencyKey,
  scheduleRateLimitError,
  schedulingSession
} from "../../../../../../lib/scheduling-api";
import { draftScheduleProjection } from "../../../../../../lib/scheduling";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

export async function POST(request: Request, context: { params: Promise<{ locationId: string }> }) {
  if (!requireSameOrigin(request)) return scheduleError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return scheduleError("UNAUTHENTICATED", 401, "Authentication is required.");
  if (current.policy.tenantId === undefined) {
    return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
  }
  const rateLimit = consumeBusinessMutationRateLimit({
    actorUserId: current.session.user.id,
    tenantId: current.policy.tenantId,
    operation: "schedule.draft.create"
  });
  if (!rateLimit.allowed) return scheduleRateLimitError(rateLimit.retryAfterSeconds);
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) {
    return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
  }
  const key = scheduleIdempotencyKey(request);
  if (key === null || !isScheduleJsonRequest(request)) {
    return scheduleError("INVALID_REQUEST", 400, "A valid idempotency key and JSON content type are required.");
  }
  const body = parseScheduleDraftBody(await readScheduleJson(request).catch(() => null));
  if (body === null) return scheduleError("INVALID_REQUEST", 400, "Schedule draft input is invalid.");
  try {
    const draft = await createScheduleDraftIntent(policyPool(), {
      ...schedulingSession(current), locationId,
      fromDate: body.from_date, throughDate: body.through_date, timezone: body.timezone,
      assignments: body.assignments.map((assignment) => ({
        subjectMembershipId: assignment.subject_membership_id,
        locationShiftTemplateId: assignment.shift_template_id,
        weekdays: assignment.weekdays
      })),
      idempotencyKey: key
    });
    return Response.json(draftScheduleProjection({
      scheduleVersionId: draft.scheduleVersionId,
      version: draft.version,
      state: draft.state,
      fromDate: draft.fromDate,
      throughDate: draft.throughDate
    }, []), { headers: { "cache-control": "no-store, private", pragma: "no-cache" } });
  } catch (error) {
    return scheduleDatabaseError(error);
  }
}
