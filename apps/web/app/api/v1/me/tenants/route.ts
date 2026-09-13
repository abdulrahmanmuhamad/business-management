import { listAccessibleMemberships } from "@bm/database";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";

export async function GET() {
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  const memberships = await listAccessibleMemberships(policyPool(), current.session.user.id);
  return Response.json({ tenants: memberships.map((item) => ({ tenantId: item.tenantId, role: item.role })) });
}
