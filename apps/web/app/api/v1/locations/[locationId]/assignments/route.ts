import { uuidString } from "../../../../../../lib/api-security";
import {
  parseAssignmentLimit,
  scheduleDatabaseError,
  scheduleError,
  schedulingSession
} from "../../../../../../lib/scheduling-api";
import {
  boundedCursorSecret,
  encodeBoundedCursor,
  parseBoundedCursor,
  type BoundedCursorScope
} from "../../../../../../lib/bounded-cursor";
import { pageCurrentPublishedScheduleAssignments } from "@bm/database";
import { publicCurrentScheduleAssignment } from "../../../../../../lib/scheduling";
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
    const secret = boundedCursorSecret();
    const scope: BoundedCursorScope = {
      actorUserId: current.session.user.id,
      tenantId: current.policy.tenantId,
      locationId,
      supportGrantId: current.policy.supportGrantId ?? null,
      collection: "current-published-assignments",
      filter: ""
    };
    const cursorValue = url.searchParams.get("cursor");
    const cursor = cursorValue === null ? null : parseBoundedCursor(cursorValue, secret, scope);
    if (cursorValue !== null && cursor === null) {
      return scheduleError("INVALID_REQUEST", 400, "Assignment query is invalid.");
    }
    const snapshotParts = cursor?.snapshot?.split(":") ?? [];
    const expectedScheduleId = snapshotParts[0];
    const expectedScheduleVersion = snapshotParts[1] === undefined ? undefined : Number(snapshotParts[1]);
    if (cursor !== null && (expectedScheduleId === undefined || uuidString(expectedScheduleId) === null ||
        !Number.isSafeInteger(expectedScheduleVersion) || Number(expectedScheduleVersion) < 1)) {
      return scheduleError("INVALID_REQUEST", 400, "Assignment query is invalid.");
    }
    const projection = await pageCurrentPublishedScheduleAssignments(policyPool(), {
      ...schedulingSession(current), locationId, limit,
      ...(cursor === null ? {} : {
        afterId: cursor.lastId,
        expectedScheduleId,
        expectedScheduleVersion: Number(expectedScheduleVersion)
      })
    });
    if (projection === null) return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
    const items = projection.items.map((item) => publicCurrentScheduleAssignment(item, projection.locationLabel));
    const last = items.at(-1);
    const snapshot = projection.currentScheduleVersionId === null || projection.currentScheduleVersion === null
      ? null : `${projection.currentScheduleVersionId}:${projection.currentScheduleVersion}`;
    return Response.json({
      items,
      next_cursor: projection.hasMore && last !== undefined && snapshot !== null
        ? encodeBoundedCursor(secret, scope, { lastId: last.id, snapshot }) : null,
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
    return scheduleDatabaseError(error);
  }
}
