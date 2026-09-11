import { requirePermission, withPolicyTransaction } from "@bm/database";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

export async function GET(_request: Request, context: { params: Promise<{ locationId: string }> }) {
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (current.policy.tenantId === undefined) return Response.json({ error: "not_found" }, { status: 404 });
  const { locationId } = await context.params;
  try {
    requirePermission(current.policy, { locationId, feature: "about", action: "view", fields: ["name", "location_type", "timezone", "currency"] });
  } catch {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  try {
    const result = await withPolicyTransaction(policyPool(), {
      actorId: current.session.user.id,
      tenantId: current.policy.tenantId,
      ...(current.policy.supportGrantId === undefined ? {} : { supportGrantId: current.policy.supportGrantId })
    }, (client) => client.query(
      "SELECT id, name, location_type, timezone, currency FROM bm.locations WHERE id = $1", [locationId]
    ));
    return result.rows[0] === undefined ? Response.json({ error: "not_found" }, { status: 404 }) : Response.json(result.rows[0]);
  } catch {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
}
