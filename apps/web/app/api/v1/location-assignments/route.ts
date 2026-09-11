import { assignLocation } from "@bm/database";
import { objectBody, requireSameOrigin } from "../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (current.policy.tenantId === undefined) return Response.json({ error: "not_found" }, { status: 404 });
  const body = objectBody(await request.json().catch(() => null));
  const role = body?.role;
  if (body === null || typeof body.membershipId !== "string" || typeof body.locationId !== "string" ||
      typeof body.activeFrom !== "string" || !["manager", "employee"].includes(String(role)) ||
      (body.activeUntil !== undefined && typeof body.activeUntil !== "string")) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  try {
    const assignmentId = await assignLocation(policyPool(), {
      tenantId: current.policy.tenantId,
      actorUserId: current.session.user.id,
      membershipId: body.membershipId,
      locationId: body.locationId,
      role: role as "manager" | "employee",
      activeFrom: body.activeFrom,
      ...(typeof body.activeUntil === "string" ? { activeUntil: body.activeUntil } : {})
    });
    return Response.json({ assignmentId }, { status: 201 });
  } catch {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
}
