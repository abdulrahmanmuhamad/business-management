import { activateSupportGrantSession } from "@bm/database";
import { requireSameOrigin, strictObjectBody, uuidString } from "../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  const body = strictObjectBody(await request.json().catch(() => null), ["grantId"]);
  const grantId = uuidString(body?.grantId);
  if (body === null || grantId === null) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  try {
    return Response.json(await activateSupportGrantSession(policyPool(), {
      sessionId: current.session.session.id, grantId
    }));
  } catch {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
}
