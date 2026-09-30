import { getScheduleDraftIntent } from "@bm/database";
import { requireSameOriginRead, uuidString } from "../../../../../../../lib/api-security";
import {
  scheduleDatabaseError,
  scheduleError,
  schedulingSession
} from "../../../../../../../lib/scheduling-api";
import { authenticatedContext, policyPool } from "../../../../../../../lib/server-context";

const privateHeaders = { "cache-control": "no-store, private", pragma: "no-cache" };

export async function GET(request: Request, context: {
  params: Promise<{ locationId: string; scheduleId: string }>;
}) {
  if (!requireSameOriginRead(request)) return scheduleError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return scheduleError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId, scheduleId } = await context.params;
  if (uuidString(locationId) === null || uuidString(scheduleId) === null) {
    return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
  }
  try {
    const schedule = await getScheduleDraftIntent(policyPool(), {
      ...schedulingSession(current), scheduleVersionId: scheduleId
    });
    if (schedule === null || schedule.locationId !== locationId) {
      return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
    }
    return Response.json({
      id: schedule.scheduleVersionId,
      version: schedule.version,
      state: schedule.state,
      from_date: schedule.fromDate,
      through_date: schedule.throughDate,
      timezone: schedule.timezone,
      patterns: schedule.assignmentIntents.map((intent) => ({
        id: intent.assignmentIntentId,
        subject_membership_id: intent.subjectMembershipId,
        shift_template_id: intent.locationShiftTemplateId,
        weekdays: intent.weekdays,
        template: {
          name: intent.template.name,
          local_start: intent.template.localStartTime,
          local_end: intent.template.localEndTime,
          end_day_offset: intent.template.endDayOffset,
          grace_before_seconds: intent.template.graceBeforeSeconds,
          grace_after_seconds: intent.template.graceAfterSeconds,
          version: intent.template.version
        }
      }))
    }, { headers: privateHeaders });
  } catch (error) {
    return scheduleDatabaseError(error);
  }
}
