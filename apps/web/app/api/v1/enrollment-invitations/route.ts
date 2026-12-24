import { createEnrollmentInvitation, listEnrollmentInvitations } from "@bm/database";
import { idempotencyKey, requireSameOrigin, requireSameOriginRead, strictObjectBody, uuidString } from "../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";
import { canManageEnrollment } from "../../../../lib/enrollment-authority";
import { sendInvitationEmail } from "../../../../lib/invitation-mail";
import { enrollmentHeaders as headers, enrollmentMutationError, enrollmentRateLimit } from "../../../../lib/enrollment-http";


export async function GET(request: Request) {
  if (!requireSameOriginRead(request)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const current = await authenticatedContext().catch(() => null);
  if (current === null) { const anonymousLimit = enrollmentRateLimit(request, "enrollment.invitation.list"); if (anonymousLimit !== null) return anonymousLimit; return Response.json({ error: "unauthenticated" }, { status: 401, headers }); }
  const limited = enrollmentRateLimit(request, "enrollment.invitation.list", current);
  if (limited !== null) return limited;
  if (!canManageEnrollment(current.policy)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  try {
    return Response.json({ items: await listEnrollmentInvitations(policyPool(), current.session.session.id) }, { headers });
  } catch {
    return Response.json({ error: "forbidden" }, { status: 403, headers });
  }
}

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const current = await authenticatedContext().catch(() => null);
  if (current === null) { const anonymousLimit = enrollmentRateLimit(request, "enrollment.invitation.create"); if (anonymousLimit !== null) return anonymousLimit; return Response.json({ error: "unauthenticated" }, { status: 401, headers }); }
  const limited = enrollmentRateLimit(request, "enrollment.invitation.create", current);
  if (limited !== null) return limited;
  if (!canManageEnrollment(current.policy)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const key = idempotencyKey(request);
  const body = strictObjectBody(await request.json().catch(() => null), ["email", "role", "expiresInHours", "location_ids"]);
  const role = body?.role;
  const hours = body?.expiresInHours;
  // A partner for only some stores (migration 283). Left out: every store.
  const asked = body?.location_ids, stores = Array.isArray(asked) ? asked.map((value: unknown) => typeof value === "string" ? uuidString(value) : null) : undefined;
  if (asked !== undefined && (stores === undefined || role !== "partner" || stores.length < 1 || stores.length > 200 || stores.includes(null))) {
    return Response.json({ error: "invalid_request" }, { status: 400, headers });
  }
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
      idempotencyKey: key,
      ...(stores === undefined ? {} : { locationIds: stores.filter((value) => value !== null) })
    });
    const redeemUrl = `/enroll#token=${encodeURIComponent(created.secret)}`;
    const emailSent = await sendInvitationEmail({
      email: body.email, role: String(role), redeemPath: redeemUrl, expiresInHours: hours, inviterName: current.session.user.name || ""
    });
    return Response.json({
      id: created.id, version: created.version, expires_at: created.expires_at, redeem_url: redeemUrl, email_sent: emailSent
    }, { status: 201, headers });
  } catch (error) { return enrollmentMutationError(error); }
}
