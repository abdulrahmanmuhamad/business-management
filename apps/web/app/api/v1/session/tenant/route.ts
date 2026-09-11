import { listAccessibleMemberships } from "@bm/database";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";
import { requireSameOrigin } from "../../../../../lib/api-security";

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  const body: unknown = await request.json().catch(() => null);
  const tenantId = body !== null && typeof body === "object" && "tenantId" in body && typeof body.tenantId === "string"
    ? body.tenantId : undefined;
  if (tenantId === undefined) return Response.json({ error: "invalid_request" }, { status: 400 });
  const memberships = await listAccessibleMemberships(policyPool(), current.session.user.id);
  if (!memberships.some((membership) => membership.tenantId === tenantId)) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  await policyPool().query(
    "UPDATE bm_auth.sessions SET selected_tenant_id = $1, selected_support_grant_id = NULL, updated_at = transaction_timestamp() WHERE id = $2 AND user_id = $3",
    [tenantId, current.session.session.id, current.session.user.id]
  );
  return Response.json({ selected: true });
}
