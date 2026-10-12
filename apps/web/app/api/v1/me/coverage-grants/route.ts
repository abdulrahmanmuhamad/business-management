import {
  boundedCursorSecret,
  encodeBoundedCursor,
  parseBoundedCursor,
  type BoundedCursorScope
} from "../../../../../lib/bounded-cursor";
import {
  coverageDatabaseError,
  parseAssignmentLimit,
  scheduleError
} from "../../../../../lib/scheduling-api";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";
import {
  listWorkforcePersonalCoveragePage,
  projectTemporaryCoverage
} from "../../../../../lib/workforce-access";

export async function GET(request: Request) {
  const current = await authenticatedContext();
  if (current === null || current.policy.tenantId === undefined) {
    return scheduleError("UNAUTHENTICATED", 401, "An active personal membership is required.");
  }
  const url = new URL(request.url);
  if ([...url.searchParams.keys()].some((key) => key !== "cursor" && key !== "limit") ||
      url.searchParams.getAll("cursor").length > 1 || url.searchParams.getAll("limit").length > 1) {
    return scheduleError("INVALID_REQUEST", 400, "Personal coverage query is invalid.");
  }
  const limit = parseAssignmentLimit(url.searchParams.get("limit"));
  if (limit === null) return scheduleError("INVALID_REQUEST", 400, "Personal coverage query is invalid.");
  try {
    const scope: BoundedCursorScope = {
      actorUserId: current.session.user.id,
      tenantId: current.policy.tenantId,
      locationId: current.policy.tenantId,
      supportGrantId: null,
      collection: "personal-temporary-coverage",
      filter: "self"
    };
    const secret = boundedCursorSecret();
    const cursorValue = url.searchParams.get("cursor");
    const cursor = cursorValue === null ? null : parseBoundedCursor(cursorValue, secret, scope);
    if (cursorValue !== null && cursor === null) {
      return scheduleError("INVALID_REQUEST", 400, "Personal coverage query is invalid.");
    }
    const page = await listWorkforcePersonalCoveragePage(policyPool(), {
      sessionId: current.session.session.id,
      limit,
      ...(cursor === null ? {} : { afterId: cursor.lastId })
    });
    if (page === null) {
      return scheduleError("UNAUTHENTICATED", 401, "Personal coverage authorization is no longer active.");
    }
    const snapshot = `${page.snapshot.membershipId}:${page.snapshot.membershipVersion}:${page.snapshot.projectionVersion}`;
    if (cursor?.snapshot !== null && cursor?.snapshot !== undefined && cursor.snapshot !== snapshot) {
      return scheduleError("STATE_CONFLICT", 409, "Temporary coverage changed. Restart pagination.");
    }
    const items = page.items.map(projectTemporaryCoverage);
    const last = items.at(-1);
    return Response.json({
      items,
      next_cursor: page.hasMore && last !== undefined
        ? encodeBoundedCursor(secret, scope, { lastId: last.id, snapshot }) : null
    }, { headers: { "cache-control": "no-store, private", pragma: "no-cache" } });
  } catch (error) {
    return coverageDatabaseError(error);
  }
}
