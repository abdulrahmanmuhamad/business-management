import { databaseErrorCode, projectLocationAccessSetup } from "@bm/database";
import { requireSameOriginRead, uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

const privateHeaders = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export async function GET(request: Request, context: { params: Promise<{ locationId: string }> }) {
  if (!requireSameOriginRead(request)) {
    return Response.json({ error: "forbidden" }, { status: 403, headers: privateHeaders });
  }
  const current = await authenticatedContext();
  if (current === null) {
    return Response.json({ error: "unauthenticated" }, { status: 401, headers: privateHeaders });
  }
  const { locationId } = await context.params;
  if (uuidString(locationId) === null || current.policy.support !== undefined) {
    return Response.json({ error: "not_found" }, { status: 404, headers: privateHeaders });
  }
  try {
    const result = await projectLocationAccessSetup(policyPool(), {
      sessionId: current.session.session.id,
      locationId
    });
    return result === null
      ? Response.json({ error: "not_found" }, { status: 404, headers: privateHeaders })
      : Response.json(result, { headers: privateHeaders });
  } catch (error) {
    return Response.json(
      { error: databaseErrorCode(error) === "42501" ? "forbidden" : "unavailable" },
      { status: databaseErrorCode(error) === "42501" ? 403 : 503, headers: privateHeaders }
    );
  }
}
