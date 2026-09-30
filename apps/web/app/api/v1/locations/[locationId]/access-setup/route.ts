import { databaseErrorCode, pageLocationAccessSetup, type LocationAccessSetupCollection } from "@bm/database";
import { requireSameOriginRead, uuidString } from "../../../../../../lib/api-security";
import {
  boundedCursorSecret,
  encodeBoundedCursor,
  parseBoundedCursor,
  type BoundedCursorScope
} from "../../../../../../lib/bounded-cursor";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

const privateHeaders = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export async function GET(request: Request, context: { params: Promise<{ locationId: string }> }) {
  if (!requireSameOriginRead(request)) {
    return Response.json({ error: "forbidden" }, { status: 403, headers: privateHeaders });
  }
  const current = await authenticatedContext();
  if (current === null) {
    return Response.json({ error: "unauthenticated" }, { status: 401, headers: privateHeaders });
  }
  const { locationId } = await context.params;
  if (uuidString(locationId) === null || current.policy.support !== undefined) {
    return Response.json({ error: "not_found" }, { status: 404, headers: privateHeaders });
  }
  if (current.policy.tenantId === undefined) {
    return Response.json({ error: "not_found" }, { status: 404, headers: privateHeaders });
  }
  const url = new URL(request.url);
  if ([...url.searchParams.keys()].some((key) => !["collection", "cursor", "limit"].includes(key))) {
    return Response.json({ error: "invalid_request" }, { status: 400, headers: privateHeaders });
  }
  const collection = url.searchParams.get("collection") ?? "members";
  if (!["members", "assignments", "grants"].includes(collection)) {
    return Response.json({ error: "invalid_request" }, { status: 400, headers: privateHeaders });
  }
  const limitText = url.searchParams.get("limit") ?? "50";
  if (!/^[1-9][0-9]{0,2}$/u.test(limitText) || Number(limitText) > 100) {
    return Response.json({ error: "invalid_request" }, { status: 400, headers: privateHeaders });
  }
  try {
    const secret = boundedCursorSecret();
    const scope: BoundedCursorScope = {
      actorUserId: current.session.user.id, tenantId: current.policy.tenantId,
      locationId, supportGrantId: null, collection: `access-setup:${collection}`, filter: ""
    };
    const cursorValue = url.searchParams.get("cursor");
    const cursor = cursorValue === null ? null : parseBoundedCursor(cursorValue, secret, scope);
    if (cursorValue !== null && cursor === null) {
      return Response.json({ error: "invalid_cursor" }, { status: 400, headers: privateHeaders });
    }
    const result = await pageLocationAccessSetup(policyPool(), {
      sessionId: current.session.session.id, locationId,
      collection: collection as LocationAccessSetupCollection,
      ...(cursor === null ? {} : { afterId: cursor.lastId }), limit: Number(limitText)
    });
    const last = result.items.at(-1);
    const lastId = typeof last?.id === "string" ? last.id : null;
    const nextCursor = result.hasMore && lastId !== null
      ? encodeBoundedCursor(secret, scope, { lastId, snapshot: null }) : null;
    return Response.json({
      location_id: result.locationId,
      can_manage_assignments: result.canManageAssignments,
      collection: result.collection,
      items: result.items,
      next_cursor: nextCursor
    }, { headers: privateHeaders });
  } catch (error) {
    return Response.json(
      { error: databaseErrorCode(error) === "42501" ? "not_found" : "unavailable" },
      { status: databaseErrorCode(error) === "42501" ? 404 : 503, headers: privateHeaders }
    );
  }
}
