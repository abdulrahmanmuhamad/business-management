import { changeLocationAssignment } from "@bm/database";
import {
  commandErrorResponse, idempotencyKey, requireSameOrigin, strictObjectBody, uuidString
} from "../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";
import { hasBoundedManagerSetupAuthority } from "../../../../../lib/operations-admin";

export async function PATCH(request: Request, context: { params: Promise<{ assignmentId: string }> }) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (current.policy.tenantId === undefined) return Response.json({ error: "not_found" }, { status: 404 });
  const { assignmentId } = await context.params;
  const commandKey = idempotencyKey(request);
  const body = strictObjectBody(await request.json().catch(() => null),
    ["role", "status", "activeFrom", "activeUntil", "expectedVersion"]);
  if (uuidString(assignmentId) === null || commandKey === null || body === null ||
      !["manager", "employee"].includes(String(body.role)) ||
      !["active", "inactive"].includes(String(body.status)) || typeof body.activeFrom !== "string" ||
      (body.activeUntil !== undefined && typeof body.activeUntil !== "string") ||
      !Number.isInteger(body.expectedVersion) || Number(body.expectedVersion) < 1) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  if (current.policy.membership?.role === "manager") {
    const assignmentLocation = current.policy.locations.find((item) =>
      hasBoundedManagerSetupAuthority(current.policy, item.locationId));
    if (assignmentLocation === undefined) {
      return Response.json({ error: "forbidden", message: "Location setup authority is not active." }, { status: 403 });
    }
  }
  try {
    const result = await changeLocationAssignment(policyPool(), {
      tenantId: current.policy.tenantId, actorUserId: current.session.user.id, assignmentId,
      role: body.role as "manager" | "employee", status: body.status as "active" | "inactive",
      activeFrom: body.activeFrom, ...(typeof body.activeUntil === "string" ? { activeUntil: body.activeUntil } : {}),
      expectedVersion: Number(body.expectedVersion), idempotencyKey: commandKey
    });
    return Response.json(result);
  } catch (error) {
    return commandErrorResponse(error);
  }
}
