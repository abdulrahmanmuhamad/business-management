import { approveSupportGrant } from "@bm/database";
import { requireSameOrigin } from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

export async function POST(request: Request, context: { params: Promise<{ grantId: string }> }) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (current.policy.tenantId === undefined) return Response.json({ error: "not_found" }, { status: 404 });
  const { grantId } = await context.params;
  try {
    await approveSupportGrant(policyPool(), {
      tenantId: current.policy.tenantId,
      grantId,
      ownerUserId: current.session.user.id,
      authMethod: current.session.session.authMethod
    });
    return Response.json({ grantId, status: "approved" });
  } catch {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
}
