import { readGuestInvite } from "@bm/database";
import { requireSameOrigin, strictObjectBody } from "../../../../../lib/api-security";
import { policyPool } from "../../../../../lib/server-context";
import { enrollmentHeaders as headers, enrollmentRateLimit } from "../../../../../lib/enrollment-http";

/** POST { token }: what a guest invite is for (location, work days, end), shown on the sign-up page (owner, 15 Nov 2026). */
export async function POST(request: Request) {
  const limited = enrollmentRateLimit(request, "enrollment.status"); if (limited !== null) return limited;
  if (!requireSameOrigin(request)) return Response.json({ guest: null }, { headers });
  const body = strictObjectBody(await request.json().catch(() => null), ["token"]);
  if (typeof body?.token !== "string" || body.token.length < 32 || body.token.length > 200) return Response.json({ guest: null }, { headers });
  const guest = await readGuestInvite(policyPool(), body.token).catch(() => null);
  return Response.json({ guest: guest !== null && guest.status === "invited" ? guest : null }, { headers });
}
