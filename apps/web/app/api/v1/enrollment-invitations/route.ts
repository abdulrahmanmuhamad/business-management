import { createEnrollmentInvitation, databaseErrorCode, listEnrollmentInvitations } from "@bm/database";
import { idempotencyKey, requireSameOrigin, requireSameOriginRead, strictObjectBody } from "../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";

const headers = { "Cache-Control": "private, no-store", Pragma: "no-cache" };

export async function GET(request: Request) {
  if (!requireSameOriginRead(request)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401, headers });
  try {
    return Response.json({ items: await listEnrollmentInvitations(policyPool(), current.session.session.id) }, { headers });
  } catch {
    return Response.json({ error: "forbidden" }, { status: 403, headers });
  }
}

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401, headers });
  const key = idempotencyKey(request);
  const body = strictObjectBody(await request.json().catch(() => null), ["email", "role", "expiresInHours"]);
  const role = body?.role;
  const hours = body?.expiresInHours;
  if (key === null || typeof body?.email !== "string" || !["employee", "manager", "partner"].includes(String(role)) ||
      typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 168) {
    return Response.json({ error: "invalid_request" }, { status: 400, headers });
  }
  try {
    const created = await createEnrollmentInvitation(policyPool(), {
      sessionId: current.session.session.id,
      email: body.email,
      role: role as "employee" | "manager" | "partner",
      expiresInHours: hours,
      idempotencyKey: key
    });
    return Response.json({
      id: created.id, version: created.version, expires_at: created.expires_at,
      redeem_url: `/enroll#token=${encodeURIComponent(created.secret)}`
    }, { status: 201, headers });
  } catch (error) {
    const code = databaseErrorCode(error);
    return Response.json({ error: code === "BM422" ? "invalid_request" : code === "BM409" ? "state_conflict" : "forbidden" },
      { status: code === "BM422" ? 400 : code === "BM409" ? 409 : 403, headers });
  }
}
