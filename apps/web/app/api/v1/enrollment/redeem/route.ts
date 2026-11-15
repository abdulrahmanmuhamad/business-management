import { activateMyGuestAccess, redeemEnrollmentInvitation } from "@bm/database";
import { idempotencyKey, requireSameOrigin, strictObjectBody } from "../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";
import { enrollmentHeaders as headers, enrollmentMutationError, enrollmentRateLimit } from "../../../../../lib/enrollment-http";

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ state: "unavailable" }, { headers });
  const current = await authenticatedContext().catch(() => null);
  const body = strictObjectBody(await request.json().catch(() => null), ["token"]);
  if (current === null) { const anonymousLimit = enrollmentRateLimit(request, "enrollment.redeem"); if (anonymousLimit !== null) return anonymousLimit; return Response.json({ error: "unauthenticated" }, { status: 401, headers }); }
  const limited = enrollmentRateLimit(request, "enrollment.redeem", current); if (limited !== null) return limited;
  const key = idempotencyKey(request);
  if (key === null || typeof body?.token !== "string") return Response.json({ error: "invalid_request" }, { status: 400, headers });
  try {
    const result = await redeemEnrollmentInvitation(policyPool(), current.session.session.id, body.token, key);
    // A guest's access starts as soon as they accept (owner, 15 Nov 2026).
    const guest = result.state === "redeemed" ? await activateMyGuestAccess(policyPool(), current.session.session.id).catch(() => ({ guest: false })) : { guest: false };
    return Response.json({ ...result, guest: guest.guest }, { headers });
  }
  catch (error) { return enrollmentMutationError(error); }
}
