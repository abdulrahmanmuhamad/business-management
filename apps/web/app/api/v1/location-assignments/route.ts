import { assignLocation, databaseErrorCode, databaseErrorConstraint } from "@bm/database";
import { commandErrorResponse, idempotencyKey, requireSameOrigin, strictObjectBody, uuidString } from "../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";
import { hasBoundedManagerSetupAuthority } from "../../../../lib/operations-admin";

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (current.policy.tenantId === undefined) return Response.json({ error: "not_found" }, { status: 404 });
  const commandKey = idempotencyKey(request);
  const body = strictObjectBody(await request.json().catch(() => null),
    ["membershipId", "locationId", "role", "activeFrom", "activeUntil"]);
  const role = body?.role;
  const membershipId = uuidString(body?.membershipId), locationId = uuidString(body?.locationId);
  if (commandKey === null || body === null || membershipId === null || locationId === null ||
      typeof body.activeFrom !== "string" || !["manager", "employee"].includes(String(role)) ||
      (body.activeUntil !== undefined && typeof body.activeUntil !== "string")) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  if (current.policy.membership?.role === "manager" &&
      !hasBoundedManagerSetupAuthority(current.policy, locationId)) {
    return Response.json({ error: "forbidden", message: "Location setup authority is not active." }, { status: 403 });
  }
  try {
    const assignmentId = await assignLocation(policyPool(), {
      tenantId: current.policy.tenantId,
      actorUserId: current.session.user.id,
      membershipId,
      locationId,
      role: role as "manager" | "employee",
      activeFrom: body.activeFrom,
      ...(typeof body.activeUntil === "string" ? { activeUntil: body.activeUntil } : {}),
      idempotencyKey: commandKey
    });
    return Response.json({ assignmentId }, { status: 201 });
  } catch (error) {
    if (databaseErrorCode(error) === "BM409" && databaseErrorConstraint(error) === "employee_location_single_active_record") {
      return Response.json({ error: "already_assigned", message: "This person already works at this location. Change their existing assignment instead." }, { status: 409 });
    }
    return commandErrorResponse(error);
  }
}
