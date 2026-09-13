import { readAuthorizedLocationAbout } from "@bm/database";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";
import { uuidString } from "../../../../../../lib/api-security";

export async function GET(_request: Request, context: { params: Promise<{ locationId: string }> }) {
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (current.policy.tenantId === undefined) return Response.json({ error: "not_found" }, { status: 404 });
  const { locationId } = await context.params;
  if (uuidString(locationId) === null) return Response.json({ error: "not_found" }, { status: 404 });
  try {
    const result = await readAuthorizedLocationAbout(policyPool(), {
      tenantId: current.policy.tenantId,
      actorUserId: current.session.user.id,
      locationId,
      ...(current.policy.supportGrantId === undefined ? {} : { supportGrantId: current.policy.supportGrantId })
    });
    return result === undefined ? Response.json({ error: "not_found" }, { status: 404 }) : Response.json(result);
  } catch {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
}
