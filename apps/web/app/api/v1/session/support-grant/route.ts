import { resolvePolicyContext } from "@bm/database";
import { objectBody, requireSameOrigin } from "../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  const body = objectBody(await request.json().catch(() => null));
  if (body === null || typeof body.tenantId !== "string" || typeof body.grantId !== "string") {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  try {
    await resolvePolicyContext(policyPool(), current.session.user.id, {
      selectedTenantId: body.tenantId, supportGrantId: body.grantId
    });
    await policyPool().query(
      `UPDATE bm_auth.sessions SET selected_tenant_id = $1, selected_support_grant_id = $2,
       updated_at = transaction_timestamp() WHERE id = $3 AND user_id = $4`,
      [body.tenantId, body.grantId, current.session.session.id, current.session.user.id]
    );
    return Response.json({ selected: true });
  } catch {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
}
