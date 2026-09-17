import { randomUUID } from "node:crypto";
import { createLocationShiftTemplate } from "@bm/database";
import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { consumeBusinessMutationRateLimit } from "../../../../../../lib/business-rate-limit";
import {
  isScheduleJsonRequest,
  parseShiftTemplateBody,
  readScheduleJson,
  scheduleDatabaseError,
  scheduleError,
  scheduleIdempotencyKey,
  scheduleRateLimitError,
  schedulingSession
} from "../../../../../../lib/scheduling-api";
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
    operation: "schedule.template.create"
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
  const body = parseShiftTemplateBody(await readScheduleJson(request).catch(() => null));
  if (body === null) return scheduleError("INVALID_REQUEST", 400, "Shift template input is invalid.");
  try {
    const result = await createLocationShiftTemplate(policyPool(), {
      ...schedulingSession(current), locationId,
      name: body.name, localStartTime: body.local_start, localEndTime: body.local_end,
      endDayOffset: body.end_day_offset,
      graceBeforeMinutes: body.grace_before_minutes,
      graceAfterMinutes: body.grace_after_minutes,
      idempotencyKey: key
    });
    return Response.json({
      id: result.locationShiftTemplateId,
      version: result.version,
      status: "accepted",
      request_id: randomUUID()
    }, { headers: { "cache-control": "no-store, private", pragma: "no-cache" } });
  } catch (error) {
    return scheduleDatabaseError(error);
  }
}
