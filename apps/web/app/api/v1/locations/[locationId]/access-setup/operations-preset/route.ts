import {
  applyLocationOperationsPreset,
  databaseErrorCode,
  databaseErrorConstraint
} from "@bm/database";
import {
  idempotencyKey,
  requireSameOrigin,
  strictObjectBody,
  uuidString
} from "../../../../../../../lib/api-security";
import { consumeBusinessMutationRateLimit } from "../../../../../../../lib/business-rate-limit";
import { authenticatedContext, policyPool } from "../../../../../../../lib/server-context";

const privateHeaders = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export async function POST(request: Request, context: { params: Promise<{ locationId: string }> }) {
  if (!requireSameOrigin(request)) {
    return Response.json({ error: "forbidden" }, { status: 403, headers: privateHeaders });
  }
  const current = await authenticatedContext();
  if (current === null) {
    return Response.json({ error: "unauthenticated" }, { status: 401, headers: privateHeaders });
  }
  if (current.policy.tenantId === undefined || current.policy.support !== undefined) {
    return Response.json({ error: "not_found" }, { status: 404, headers: privateHeaders });
  }
  const { locationId } = await context.params;
  const key = idempotencyKey(request);
  const body = strictObjectBody(await request.json().catch(() => null), [
    "membership_id", "kind", "include_cancel", "expected_assignment_version"
  ]);
  const membershipId = uuidString(body?.membership_id);
  if (uuidString(locationId) === null || key === null || body === null || membershipId === null ||
      !["employee", "manager", "manager_no_payroll"].includes(String(body.kind)) || typeof body.include_cancel !== "boolean" ||
      !Number.isSafeInteger(body.expected_assignment_version) || Number(body.expected_assignment_version) < 1) {
    return Response.json({ error: "invalid_request" }, { status: 400, headers: privateHeaders });
  }
  const rateLimit = consumeBusinessMutationRateLimit({
    actorUserId: current.session.user.id,
    tenantId: current.policy.tenantId,
    operation: "access.location_operations_preset.apply"
  });
  if (!rateLimit.allowed) {
    return Response.json({ error: "rate_limited" }, {
      status: 429,
      headers: { ...privateHeaders, "retry-after": String(rateLimit.retryAfterSeconds) }
    });
  }
  try {
    const result = await applyLocationOperationsPreset(policyPool(), {
      sessionId: current.session.session.id,
      locationId,
      membershipId,
      kind: body.kind as "employee" | "manager" | "manager_no_payroll",
      includeCancel: body.kind === "employee" ? true : body.include_cancel,
      expectedAssignmentVersion: Number(body.expected_assignment_version),
      idempotencyKey: key
    });
    return Response.json({
      status: "accepted",
      location_id: result.locationId,
      membership_id: result.membershipId,
      assignment_id: result.assignmentId,
      assignment_version: result.assignmentVersion,
      kind: result.kind,
      include_cancel: result.includeCancel,
      operations_grant_id: result.operationsGrantId,
      schedules_grant_id: result.schedulesGrantId,
      created_grant_ids: result.createdGrantIds
    }, { headers: privateHeaders });
  } catch (error) {
    const code = databaseErrorCode(error);
    const constraint = databaseErrorConstraint(error);
    if (code === "42501") {
      return Response.json({ error: "not_found" }, { status: 404, headers: privateHeaders });
    }
    if (code === "BM422" || code === "22P02" || code === "22007") {
      return Response.json({ error: "invalid_request" }, { status: 400, headers: privateHeaders });
    }
    if (code === "BM409") {
      return Response.json({
        error: constraint === "operations_idempotency_conflict"
          ? "idempotency_conflict" : "state_conflict"
      }, { status: 409, headers: privateHeaders });
    }
    return Response.json({ error: "unavailable" }, { status: 503, headers: privateHeaders });
  }
}
