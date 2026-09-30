import { randomUUID } from "node:crypto";
import { createLocationShiftTemplate, pageLocationShiftTemplates } from "@bm/database";
import { requireSameOrigin, requireSameOriginRead, uuidString } from "../../../../../../lib/api-security";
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
import {
  boundedCursorSecret,
  encodeBoundedCursor,
  parseBoundedCursor,
  type BoundedCursorScope
} from "../../../../../../lib/bounded-cursor";

const privateHeaders = { "cache-control": "no-store, private", pragma: "no-cache" };

export async function GET(request: Request, context: { params: Promise<{ locationId: string }> }) {
  if (!requireSameOriginRead(request)) return scheduleError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return scheduleError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) {
    return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
  }
  if (current.policy.tenantId === undefined) {
    return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
  }
  const url = new URL(request.url);
  if ([...url.searchParams.keys()].some((key) => key !== "cursor" && key !== "limit")) {
    return scheduleError("INVALID_REQUEST", 400, "Shift template query is invalid.");
  }
  const limitText = url.searchParams.get("limit") ?? "50";
  if (!/^[1-9][0-9]{0,2}$/u.test(limitText) || Number(limitText) > 100) {
    return scheduleError("INVALID_REQUEST", 400, "Shift template query is invalid.");
  }
  try {
    const secret = boundedCursorSecret();
    const scope: BoundedCursorScope = {
      actorUserId: current.session.user.id, tenantId: current.policy.tenantId, locationId,
      supportGrantId: current.policy.supportGrantId ?? null,
      collection: "shift-templates", filter: ""
    };
    const cursorValue = url.searchParams.get("cursor");
    const cursor = cursorValue === null ? null : parseBoundedCursor(cursorValue, secret, scope);
    if (cursorValue !== null && cursor === null) {
      return scheduleError("INVALID_REQUEST", 400, "Shift template cursor is invalid.");
    }
    const result = await pageLocationShiftTemplates(policyPool(), {
      ...schedulingSession(current), locationId,
      ...(cursor === null ? {} : { afterId: cursor.lastId }), limit: Number(limitText)
    });
    if (result === null) return scheduleError("NOT_FOUND", 404, "The requested schedule scope was not found.");
    const last = result.items.at(-1);
    const lastId = last?.locationShiftTemplateId ?? null;
    return Response.json({
      items: result.items.map((template) => ({
        id: template.locationShiftTemplateId,
        version: template.version,
        location_id: template.locationId,
        name: template.name,
        local_start: template.localStartTime,
        local_end: template.localEndTime,
        end_day_offset: template.endDayOffset,
        grace_before_seconds: template.graceBeforeSeconds,
        grace_after_seconds: template.graceAfterSeconds
      })),
      next_cursor: result.hasMore && lastId !== null
        ? encodeBoundedCursor(secret, scope, { lastId, snapshot: null }) : null
    }, { headers: privateHeaders });
  } catch (error) {
    return scheduleDatabaseError(error);
  }
}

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
    }, { headers: privateHeaders });
  } catch (error) {
    return scheduleDatabaseError(error);
  }
}
