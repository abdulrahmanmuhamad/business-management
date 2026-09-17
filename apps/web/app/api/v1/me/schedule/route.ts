import {
  encodePersonalScheduleCursor,
  parsePersonalScheduleCursor,
  personalScheduleCursorMatchesSnapshot,
  personalScheduleCursorSecret,
  type PersonalScheduleCursorScope
} from "../../../../../lib/personal-schedule-cursor";
import {
  parseAssignmentLimit,
  personalScheduleDatabaseError,
  scheduleError
} from "../../../../../lib/scheduling-api";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";
import {
  listWorkforcePersonalSchedulePage,
  projectPersonalScheduleAssignment
} from "../../../../../lib/workforce-access";

export async function GET(request: Request) {
  const current = await authenticatedContext();
  if (current === null || current.policy.tenantId === undefined) {
    return scheduleError("UNAUTHENTICATED", 401, "An active personal membership is required.");
  }
  const url = new URL(request.url);
  if ([...url.searchParams.keys()].some((key) => key !== "cursor" && key !== "limit") ||
      url.searchParams.getAll("cursor").length > 1 || url.searchParams.getAll("limit").length > 1) {
    return scheduleError("INVALID_REQUEST", 400, "Personal schedule query is invalid.");
  }
  try {
    const secret = personalScheduleCursorSecret();
    const scope: PersonalScheduleCursorScope = {
      actorUserId: current.session.user.id,
      tenantId: current.policy.tenantId
    };
    const cursorValue = url.searchParams.get("cursor");
    const cursor = cursorValue === null ? null : parsePersonalScheduleCursor(cursorValue, secret, scope);
    if (cursorValue !== null && cursor === null) {
      return scheduleError("INVALID_REQUEST", 400, "Personal schedule query is invalid.");
    }
    const requestedLimit = url.searchParams.has("limit")
      ? parseAssignmentLimit(url.searchParams.get("limit"))
      : null;
    if (url.searchParams.has("limit") && requestedLimit === null) {
      return scheduleError("INVALID_REQUEST", 400, "Personal schedule query is invalid.");
    }
    const limit = cursor?.limit ?? requestedLimit ?? 50;
    if (cursor !== null && requestedLimit !== null && requestedLimit !== cursor.limit) {
      return scheduleError("INVALID_REQUEST", 400, "Personal schedule cursor limit cannot change.");
    }
    const page = await listWorkforcePersonalSchedulePage(policyPool(), {
      sessionId: current.session.session.id,
      ...(cursor === null ? {} : { after: cursor.after }),
      limit
    });
    if (page === null) {
      return scheduleError("UNAUTHENTICATED", 401, "Personal schedule authorization is no longer active.");
    }
    if (cursor !== null && !personalScheduleCursorMatchesSnapshot(cursor, page.snapshot)) {
      return scheduleError("STATE_CONFLICT", 409, "The personal schedule changed. Restart pagination.");
    }
    if (page.hasMore !== (page.nextKey !== null)) {
      return scheduleError("UNAVAILABLE", 503, "Personal schedule pagination is temporarily unavailable.");
    }
    const nextCursor = page.nextKey === null ? null : encodePersonalScheduleCursor(secret, scope, {
      membershipId: page.snapshot.membershipId,
      membershipVersion: page.snapshot.membershipVersion,
      projectionVersion: page.snapshot.projectionVersion,
      limit,
      after: page.nextKey
    });
    return Response.json({
      items: page.items.map(projectPersonalScheduleAssignment),
      next_cursor: nextCursor
    }, { headers: { "cache-control": "no-store, private", pragma: "no-cache" } });
  } catch (error) {
    return personalScheduleDatabaseError(error);
  }
}
