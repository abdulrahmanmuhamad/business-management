import { requirePermission } from "@bm/database";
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
  const location = await policyPool().connect();
  try {
    await location.query("BEGIN");
    await location.query("SET LOCAL ROLE bm_app");
    await location.query("SELECT set_config('app.tenant_id', $1, true)", [current.policy.tenantId]);
    const result = await location.query(
      "SELECT id, name, location_type, timezone, currency FROM bm.locations WHERE id = $1", [locationId]
    );
    await location.query("COMMIT");
    return result.rows[0] === undefined ? Response.json({ error: "not_found" }, { status: 404 }) : Response.json(result.rows[0]);
  } catch (error) {
    await location.query("ROLLBACK");
    throw error;
  } finally {
    location.release();
  }
}
