import { addTenantMembership } from "@bm/database";
import { objectBody, requireSameOrigin } from "../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (current.policy.tenantId === undefined) return Response.json({ error: "not_found" }, { status: 404 });
  const body = objectBody(await request.json().catch(() => null));
  const role = body?.role;
  if (body === null || typeof body.userId !== "string" || !["partner", "manager", "employee"].includes(String(role))) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  try {
    const membershipId = await addTenantMembership(policyPool(), {
      tenantId: current.policy.tenantId,
      actorUserId: current.session.user.id,
      subjectUserId: body.userId,
      role: role as "partner" | "manager" | "employee"
    });
    return Response.json({ membershipId }, { status: 201 });
  } catch {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
}
