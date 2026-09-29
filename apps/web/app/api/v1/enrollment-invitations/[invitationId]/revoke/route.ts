import { revokeEnrollmentInvitation } from "@bm/database";
import { idempotencyKey, requireSameOrigin, strictObjectBody, uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";
import { canManageEnrollment } from "../../../../../../lib/enrollment-authority";
import { enrollmentHeaders as headers, enrollmentMutationError, enrollmentRateLimit } from "../../../../../../lib/enrollment-http";

export async function POST(request: Request, context: { params: Promise<{ invitationId: string }> }) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const current = await authenticatedContext().catch(() => null);
  const id = uuidString((await context.params).invitationId);
  const body = strictObjectBody(await request.json().catch(() => null), ["expectedVersion"]);
  if (current === null) { const anonymousLimit = enrollmentRateLimit(request, "enrollment.invitation.revoke"); if (anonymousLimit !== null) return anonymousLimit; return Response.json({ error: "unauthenticated" }, { status: 401, headers }); }
  const limited = enrollmentRateLimit(request, "enrollment.invitation.revoke", current); if (limited !== null) return limited;
  if (!canManageEnrollment(current.policy)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const key = idempotencyKey(request);
  if (key === null || id === null || !Number.isInteger(body?.expectedVersion) || Number(body?.expectedVersion) < 1)
    return Response.json({ error: "invalid_request" }, { status: 400, headers });
  try {
    return Response.json(await revokeEnrollmentInvitation(policyPool(), current.session.session.id, id, Number(body?.expectedVersion), key), { headers });
  } catch (error) { return enrollmentMutationError(error); }
}
