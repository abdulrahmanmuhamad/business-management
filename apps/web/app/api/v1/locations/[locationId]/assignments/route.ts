import { uuidString } from "../../../../../../lib/api-security";
import {
  parseAssignmentLimit,
  scheduleDatabaseError,
  scheduleError,
  schedulingSession
} from "../../../../../../lib/scheduling-api";
import {
  assignmentCursorSecret,
  AssignmentSnapshotConflictError,
  paginateAssignmentProjection,
  parseAssignmentCursor,
  type AssignmentCursorScope
} from "../../../../../../lib/assignment-cursor";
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
  const limit = parseAssignmentLimit(url.searchParams.get("limit"));
  if (limit === null) return scheduleError("INVALID_REQUEST", 400, "Assignment query is invalid.");
  try {
    const secret = assignmentCursorSecret();
    const scope: AssignmentCursorScope = {
      actorUserId: current.session.user.id,
      tenantId: current.policy.tenantId,
      locationId,
      supportGrantId: current.policy.supportGrantId ?? null
    };
    const cursorValue = url.searchParams.get("cursor");
    const cursor = cursorValue === null ? null : parseAssignmentCursor(cursorValue, secret, scope);
    if (cursorValue !== null && cursor === null) {
      return scheduleError("INVALID_REQUEST", 400, "Assignment query is invalid.");
    }
    const projection = await listLocationScheduleAssignments(policyPool(), {
      ...schedulingSession(current), locationId
    });
    const page = paginateAssignmentProjection({
      items: projection.assignments,
      snapshotIdentity: {
        locationId: projection.locationId,
        locationLabel: projection.locationLabel,
        timezone: projection.timezone,
        currentScheduleVersionId: projection.currentScheduleVersionId,
        currentScheduleVersion: projection.currentScheduleVersion,
        scheduleStatus: projection.scheduleStatus,
        fromDate: projection.fromDate,
        throughDate: projection.throughDate
      },
      limit, cursor, secret, scope
    });
    return Response.json({
      items: page.items,
      next_cursor: page.nextCursor,
      snapshot: {
        schedule_id: projection.currentScheduleVersionId,
        version: projection.currentScheduleVersion,
        state: projection.scheduleStatus,
        from_date: projection.fromDate,
        through_date: projection.throughDate,
        timezone: projection.timezone
      }
    }, { headers: { "cache-control": "no-store, private", pragma: "no-cache" } });
  } catch (error) {
    if (error instanceof AssignmentSnapshotConflictError) {
      return scheduleError("STATE_CONFLICT", 409, "The assignment list changed. Restart pagination.");
    }
    return scheduleDatabaseError(error);
  }
}
