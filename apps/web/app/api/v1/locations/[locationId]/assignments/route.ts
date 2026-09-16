import { uuidString } from "../../../../../../lib/api-security";
import {
  encodeAssignmentCursor,
  parseAssignmentCursor,
  parseAssignmentLimit,
  scheduleDatabaseError,
  scheduleError,
  scheduleLocationLabel,
  schedulingSession
} from "../../../../../../lib/scheduling-api";
import { listLocationScheduleAssignments } from "../../../../../../lib/scheduling";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

export async function GET(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const current = await authenticatedContext();
  if (current === null) return scheduleError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId } = await context.params;
  if (uuidString(locationId) === null || current.policy.tenantId === undefined) {
    return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
  }
  const url = new URL(request.url);
  if ([...url.searchParams.keys()].some((key) => key !== "cursor" && key !== "limit")) {
    return scheduleError("INVALID_REQUEST", 400, "Assignment query is invalid.");
  }
  const cursor = parseAssignmentCursor(url.searchParams.get("cursor"));
  const limit = parseAssignmentLimit(url.searchParams.get("limit"));
  if (cursor === null || limit === null) return scheduleError("INVALID_REQUEST", 400, "Assignment query is invalid.");
  try {
    const items = await listLocationScheduleAssignments(policyPool(), {
      ...schedulingSession(current), locationId,
      locationLabel: scheduleLocationLabel(current.policy, locationId),
      fromDate: cursor.fromDate, throughDate: cursor.throughDate
    });
    const page = items.slice(cursor.offset, cursor.offset + limit);
    const nextOffset = cursor.offset + page.length;
    return Response.json({
      items: page,
      next_cursor: nextOffset < items.length ? encodeAssignmentCursor({ ...cursor, offset: nextOffset }) : null
    }, { headers: { "cache-control": "no-store, private", pragma: "no-cache" } });
  } catch (error) {
    return scheduleDatabaseError(error);
  }
}
