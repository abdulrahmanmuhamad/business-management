import { inviteAccountant, listAccountants } from "@bm/database";
import { idempotencyKey, requireSameOrigin, requireSameOriginRead, strictObjectBody } from "../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";
import { sendInvitationEmail } from "../../../../lib/invitation-mail";
import { enrollmentRateLimit } from "../../../../lib/enrollment-http";
import { accountantHeaders as headers, accountantMutationError, canManageAccountants, parseAccountantScope } from "../../../../lib/accountant-http";

/** The owner's accountants and the LLC/location picker (owner, 19 Nov 2026). */
export async function GET(request: Request) {
  if (!requireSameOriginRead(request)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const current = await authenticatedContext().catch(() => null);
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401, headers });
  const limited = enrollmentRateLimit(request, "enrollment.invitation.list", current);
  if (limited !== null) return limited;
  if (!canManageAccountants(current.policy)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  try { return Response.json(await listAccountants(policyPool(), current.session.session.id), { headers }); }
  catch (error) { return accountantMutationError(error); }
}

/** The owner invites an accountant: the private link is emailed, and shown once in case the email cannot be sent. */
export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const current = await authenticatedContext().catch(() => null);
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401, headers });
  const limited = enrollmentRateLimit(request, "enrollment.invitation.create", current);
  if (limited !== null) return limited;
  if (!canManageAccountants(current.policy)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const key = idempotencyKey(request);
  const body = strictObjectBody(await request.json().catch(() => null), ["email", "expiresInHours", "legalEntities", "locations", "areas", "showPayRates", "endsOn"]);
  const scope = body === null ? null : parseAccountantScope(body);
  const hours = body?.expiresInHours;
  if (key === null || body === null || scope === null || typeof body.email !== "string" || body.email.length > 254 ||
      typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 168) {
    return Response.json({ error: "invalid_request" }, { status: 400, headers });
  }
  try {
    const created = await inviteAccountant(policyPool(), { sessionId: current.session.session.id, email: body.email, expiresInHours: hours, idempotencyKey: key, scope });
    const redeemUrl = `/enroll#token=${encodeURIComponent(created.secret)}`;
    const emailSent = await sendInvitationEmail({ email: body.email, role: "accountant", redeemPath: redeemUrl, expiresInHours: hours, inviterName: current.session.user.name || "" });
    return Response.json({ id: created.accountant_access_id, invitation_id: created.id, expires_at: created.expires_at, redeem_url: redeemUrl, email_sent: emailSent }, { status: 201, headers });
  } catch (error) { return accountantMutationError(error); }
}
