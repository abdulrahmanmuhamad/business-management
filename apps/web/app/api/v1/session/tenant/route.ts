import { databaseErrorCode, selectSessionBusiness } from "@bm/database";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";
import { requireSameOrigin, strictObjectBody, uuidString } from "../../../../../lib/api-security";

/**
 * Select the business for this session. FX-04: the membership is rechecked and locked in the same database statement
 * that updates the session (bm.session_select_business), so a membership removed before or during the switch cannot
 * be activated.
 */
export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  const expected = request.headers.get("x-bm-expected-session");
  if (expected !== null && expected !== current.session.session.id) {
    return Response.json({ error: "session_changed" }, { status: 409, headers: { "cache-control": "no-store, private" } });
  }
  const body = strictObjectBody(await request.json().catch(() => null), ["tenantId"]);
  const tenantId = uuidString(body?.tenantId) ?? undefined;
  if (tenantId === undefined) return Response.json({ error: "invalid_request" }, { status: 400 });
  try {
    await selectSessionBusiness(policyPool(), current.session.session.id, tenantId);
  } catch (error) {
    const code = databaseErrorCode(error);
    if (code === "BM404") return Response.json({ error: "not_found" }, { status: 404 });
    if (code === "BM401") return Response.json({ error: "unauthenticated" }, { status: 401 });
    return Response.json({ error: "unavailable" }, { status: 503 });
  }
  return Response.json({ selected: true });
}
