import { enrollmentInvitationStatus, readGuestInvite } from "@bm/database";
import { requireSameOrigin, strictObjectBody } from "../../../../../lib/api-security";
import { policyPool } from "../../../../../lib/server-context";
import { enrollmentHeaders as headers, enrollmentRateLimit } from "../../../../../lib/enrollment-http";

export async function POST(request: Request) {
  const limited = enrollmentRateLimit(request, "enrollment.status"); if (limited !== null) return limited;
  if (!requireSameOrigin(request)) return Response.json({ available: false, state: "unavailable" }, { headers });
  const body = strictObjectBody(await request.json().catch(() => null), ["token"]);
  if (typeof body?.token !== "string" || body.token.length < 32 || body.token.length > 200)
    return Response.json({ available: false, state: "unavailable" }, { headers });
  try {
    const [status, guest] = await Promise.all([enrollmentInvitationStatus(policyPool(), body.token), readGuestInvite(policyPool(), body.token).catch(() => null)]);
    return Response.json({ ...status, guest: status.available ? guest : null }, { headers });
  }
  catch { return Response.json({ available: false, state: "unavailable" }, { headers }); }
}
