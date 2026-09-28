import { redeemEnrollmentInvitation } from "@bm/database";
import { requireSameOrigin, strictObjectBody } from "../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";

const headers = { "Cache-Control": "private, no-store", Pragma: "no-cache" };
export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ state: "unavailable" }, { headers });
  const current = await authenticatedContext();
  const body = strictObjectBody(await request.json().catch(() => null), ["token"]);
  if (current === null || typeof body?.token !== "string") return Response.json({ state: "unavailable" }, { headers });
  try { return Response.json(await redeemEnrollmentInvitation(policyPool(), current.session.session.id, body.token), { headers }); }
  catch { return Response.json({ state: "unavailable" }, { headers }); }
}
