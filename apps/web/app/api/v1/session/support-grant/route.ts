import { resolvePolicyContext } from "@bm/database";
import { requireSameOrigin, strictObjectBody, uuidString } from "../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  const body = strictObjectBody(await request.json().catch(() => null), ["tenantId", "grantId"]);
  const tenantId = uuidString(body?.tenantId), grantId = uuidString(body?.grantId);
  if (body === null || tenantId === null || grantId === null) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  try {
    await resolvePolicyContext(policyPool(), current.session.user.id, {
      selectedTenantId: tenantId, supportGrantId: grantId
    });
    await policyPool().query(
      `UPDATE bm_auth.sessions SET selected_tenant_id = $1, selected_support_grant_id = $2,
       updated_at = transaction_timestamp() WHERE id = $3 AND user_id = $4`,
      [tenantId, grantId, current.session.session.id, current.session.user.id]
    );
    return Response.json({ selected: true });
  } catch {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
}
