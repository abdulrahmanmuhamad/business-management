import { rotateEnrollmentInvitation } from "@bm/database";
import { idempotencyKey, requireSameOrigin, strictObjectBody, uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";
import { canManageEnrollment } from "../../../../../../lib/enrollment-authority";
import { enrollmentHeaders as headers, enrollmentMutationError, enrollmentRateLimit } from "../../../../../../lib/enrollment-http";

export async function POST(request: Request, context: { params: Promise<{ invitationId: string }> }) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const current = await authenticatedContext().catch(() => null);
  const id = uuidString((await context.params).invitationId);
  const body = strictObjectBody(await request.json().catch(() => null), ["expectedVersion", "expiresInHours", "replacementSecret"]);
  const hours = body?.expiresInHours;
  if (current === null) { const anonymousLimit = enrollmentRateLimit(request, "enrollment.invitation.rotate"); if (anonymousLimit !== null) return anonymousLimit; return Response.json({ error: "unauthenticated" }, { status: 401, headers }); }
  const limited = enrollmentRateLimit(request, "enrollment.invitation.rotate", current); if (limited !== null) return limited;
  if (!canManageEnrollment(current.policy)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const key = idempotencyKey(request);
  if (key === null || id === null || !Number.isInteger(body?.expectedVersion) || typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 168 || typeof body?.replacementSecret !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(body.replacementSecret))
    return Response.json({ error: "invalid_request" }, { status: 400, headers });
  try {
    const result = await rotateEnrollmentInvitation(policyPool(), { sessionId: current.session.session.id, id,
      version: Number(body?.expectedVersion), expiresInHours: hours, replacementSecret: body.replacementSecret, idempotencyKey: key });
    return Response.json(result, { headers });
  } catch (error) { return enrollmentMutationError(error); }
}
