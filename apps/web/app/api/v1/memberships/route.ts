import { addTenantMembership } from "@bm/database";
import { commandErrorResponse, idempotencyKey, requireSameOrigin, strictObjectBody, uuidString } from "../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (current.policy.tenantId === undefined) return Response.json({ error: "not_found" }, { status: 404 });
  const commandKey = idempotencyKey(request);
  const body = strictObjectBody(await request.json().catch(() => null), ["userId", "role"]);
  const role = body?.role;
  const userId = uuidString(body?.userId);
  if (commandKey === null || body === null || userId === null || !["partner", "manager", "employee"].includes(String(role))) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  try {
    const membershipId = await addTenantMembership(policyPool(), {
      tenantId: current.policy.tenantId,
      actorUserId: current.session.user.id,
      subjectUserId: userId,
      role: role as "partner" | "manager" | "employee",
      idempotencyKey: commandKey
    });
    return Response.json({ membershipId }, { status: 201 });
  } catch (error) {
    return commandErrorResponse(error);
  }
}
