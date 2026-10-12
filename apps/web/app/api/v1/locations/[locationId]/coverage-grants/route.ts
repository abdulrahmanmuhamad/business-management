import { randomUUID } from "node:crypto";
import { createTemporaryCoverageGrantForSubject, listTemporaryCoverageGrants } from "@bm/database";
import {
  boundedCursorSecret,
  encodeBoundedCursor,
  parseBoundedCursor,
  type BoundedCursorScope
} from "../../../../../../lib/bounded-cursor";
import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { consumeBusinessMutationRateLimit } from "../../../../../../lib/business-rate-limit";
import {
  coverageDatabaseError,
  coverageGrantIntervalIsValid,
  isScheduleJsonRequest,
  parseCoverageGrantBody,
  parseAssignmentLimit,
  readScheduleJson,
  scheduleError,
  scheduleIdempotencyKey,
  scheduleRateLimitError,
  schedulingSession
} from "../../../../../../lib/scheduling-api";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";
import {
  projectCoverageMutationReceipt,
  projectTemporaryCoverage
} from "../../../../../../lib/workforce-access";

const coverageStatuses = ["all", "scheduled", "active", "expired", "revoked"] as const;

export async function GET(request: Request, context: { params: Promise<{ locationId: string }> }) {
  const current = await authenticatedContext();
  if (current === null) return scheduleError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId } = await context.params;
  if (uuidString(locationId) === null || current.policy.tenantId === undefined) {
    return scheduleError("NOT_FOUND", 404, "The requested coverage scope was not found.");
  }
  const url = new URL(request.url);
  if ([...url.searchParams.keys()].some((key) => !["cursor", "limit", "status"].includes(key)) ||
      ["cursor", "limit", "status"].some((key) => url.searchParams.getAll(key).length > 1)) {
    return scheduleError("INVALID_REQUEST", 400, "Coverage query is invalid.");
  }
  const status = url.searchParams.get("status") ?? "all";
  const limit = parseAssignmentLimit(url.searchParams.get("limit"));
  if (!coverageStatuses.includes(status as typeof coverageStatuses[number]) || limit === null) {
    return scheduleError("INVALID_REQUEST", 400, "Coverage query is invalid.");
  }
  try {
    const scope: BoundedCursorScope = {
      actorUserId: current.session.user.id,
      tenantId: current.policy.tenantId,
      locationId,
      supportGrantId: current.policy.supportGrantId ?? null,
      collection: "temporary-coverage-grants",
      filter: status
    };
    const cursorValue = url.searchParams.get("cursor");
    const cursor = cursorValue === null ? null : parseBoundedCursor(cursorValue, boundedCursorSecret(), scope);
    if (cursorValue !== null && cursor === null) {
      return scheduleError("INVALID_REQUEST", 400, "Coverage query is invalid.");
    }
    const page = await listTemporaryCoverageGrants(policyPool(), {
      ...schedulingSession(current), locationId,
      status: status as typeof coverageStatuses[number], limit,
      ...(cursor === null ? {} : { afterId: cursor.lastId })
    });
    if (page === null) return scheduleError("NOT_FOUND", 404, "The requested coverage scope was not found.");
    const items = page.items.map(projectTemporaryCoverage);
    const last = items.at(-1);
    return Response.json({
      items,
      next_cursor: page.hasMore && last !== undefined
        ? encodeBoundedCursor(boundedCursorSecret(), scope, { lastId: last.id, snapshot: null }) : null
    }, { headers: { "cache-control": "no-store, private", pragma: "no-cache" } });
  } catch (error) {
    return coverageDatabaseError(error);
  }
}

export async function POST(request: Request, context: { params: Promise<{ locationId: string }> }) {
  if (!requireSameOrigin(request)) return scheduleError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return scheduleError("UNAUTHENTICATED", 401, "Authentication is required.");
  if (current.policy.tenantId === undefined) {
    return scheduleError("NOT_FOUND", 404, "The requested coverage scope was not found.");
  }
  const rateLimit = consumeBusinessMutationRateLimit({
    actorUserId: current.session.user.id,
    tenantId: current.policy.tenantId,
    operation: "schedule.coverage.create"
  });
  if (!rateLimit.allowed) return scheduleRateLimitError(rateLimit.retryAfterSeconds);
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) {
    return scheduleError("NOT_FOUND", 404, "The requested coverage scope was not found.");
  }
  const key = scheduleIdempotencyKey(request);
  if (key === null || !isScheduleJsonRequest(request)) {
    return scheduleError("INVALID_REQUEST", 400, "A valid idempotency key and JSON content type are required.");
  }
  const body = parseCoverageGrantBody(await readScheduleJson(request).catch(() => null));
  if (body === null) return scheduleError("INVALID_REQUEST", 400, "Temporary coverage input is invalid.");
  if (!coverageGrantIntervalIsValid(body)) {
    return scheduleError("INVALID_FIELDS", 422, "Temporary coverage interval is not semantically valid.");
  }
  try {
    const result = await createTemporaryCoverageGrantForSubject(policyPool(), {
      ...schedulingSession(current),
      locationId,
      subjectMembershipId: body.subject_membership_id,
      startsAt: body.starts_at,
      endsAt: body.ends_at,
      actions: body.actions,
      fields: body.fields,
      ...(body.notes === undefined ? {} : { reason: body.notes }),
      idempotencyKey: key
    });
    return Response.json(projectCoverageMutationReceipt(result, "active", randomUUID()), {
      headers: { "cache-control": "no-store, private", pragma: "no-cache" }
    });
  } catch (error) {
    return coverageDatabaseError(error);
  }
}
