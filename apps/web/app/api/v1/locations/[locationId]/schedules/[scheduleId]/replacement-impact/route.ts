import { uuidString } from "../../../../../../../../lib/api-security";
import {
  scheduleDatabaseError,
  scheduleError,
  schedulingSession
} from "../../../../../../../../lib/scheduling-api";
import { reviewPersistedScheduleReplacement } from "../../../../../../../../lib/scheduling";
import { authenticatedContext, policyPool } from "../../../../../../../../lib/server-context";

export async function GET(
  _request: Request,
  context: { params: Promise<{ locationId: string; scheduleId: string }> }
) {
  const current = await authenticatedContext();
  if (current === null) return scheduleError("UNAUTHENTICATED", 401, "Authentication is required.");
  if (current.policy.tenantId === undefined) {
    return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
  }
  const { locationId, scheduleId } = await context.params;
  if (uuidString(locationId) === null || uuidString(scheduleId) === null) {
    return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
  }
  try {
    const review = await reviewPersistedScheduleReplacement(policyPool(), {
      ...schedulingSession(current), locationId, scheduleVersionId: scheduleId
    });
    return Response.json(review, {
      headers: { "cache-control": "no-store, private", pragma: "no-cache" }
    });
  } catch (error) {
    return scheduleDatabaseError(error);
  }
}
