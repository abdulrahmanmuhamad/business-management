import { changeMembership } from "@bm/database";
import {
  commandErrorResponse, idempotencyKey, requireSameOrigin, strictObjectBody, uuidString
} from "../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";

export async function PATCH(request: Request, context: { params: Promise<{ membershipId: string }> }) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (current.policy.tenantId === undefined) return Response.json({ error: "not_found" }, { status: 404 });
  const { membershipId } = await context.params;
  const commandKey = idempotencyKey(request);
  const body = strictObjectBody(await request.json().catch(() => null), ["role", "status", "expectedVersion"]);
  if (uuidString(membershipId) === null || commandKey === null || body === null ||
      !["partner", "manager", "employee"].includes(String(body.role)) ||
      !["active", "suspended", "revoked"].includes(String(body.status)) ||
      !Number.isInteger(body.expectedVersion) || Number(body.expectedVersion) < 1) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  try {
    const result = await changeMembership(policyPool(), {
      tenantId: current.policy.tenantId, actorUserId: current.session.user.id, membershipId,
      role: body.role as "partner" | "manager" | "employee",
      status: body.status as "active" | "suspended" | "revoked",
      expectedVersion: Number(body.expectedVersion), idempotencyKey: commandKey
    });
    return Response.json(result);
  } catch (error) {
    return commandErrorResponse(error);
  }
}
