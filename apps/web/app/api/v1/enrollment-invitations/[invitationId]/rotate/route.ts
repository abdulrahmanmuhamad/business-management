import { databaseErrorCode, rotateEnrollmentInvitation } from "@bm/database";
import { requireSameOrigin, strictObjectBody, uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

const headers = { "Cache-Control": "private, no-store", Pragma: "no-cache" };
export async function POST(request: Request, context: { params: Promise<{ invitationId: string }> }) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const current = await authenticatedContext();
  const id = uuidString((await context.params).invitationId);
  const body = strictObjectBody(await request.json().catch(() => null), ["expectedVersion", "expiresInHours"]);
  const hours = body?.expiresInHours;
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401, headers });
  if (id === null || !Number.isInteger(body?.expectedVersion) || typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 168)
    return Response.json({ error: "invalid_request" }, { status: 400, headers });
  try {
    const result = await rotateEnrollmentInvitation(policyPool(), { sessionId: current.session.session.id, id,
      version: Number(body?.expectedVersion), expiresAt: new Date(Date.now() + hours * 3_600_000).toISOString() });
    return Response.json({ ...result, redeem_url: `/enroll#token=${encodeURIComponent(result.secret)}`, secret: undefined }, { headers });
  } catch (error) {
    const conflict = databaseErrorCode(error) === "BM409";
    return Response.json({ error: conflict ? "state_conflict" : "forbidden" }, { status: conflict ? 409 : 403, headers });
  }
}
