import { retryMonthCopy } from "@bm/database";
import { strictObjectBody } from "../../../../../lib/api-security";
import { policyPool } from "../../../../../lib/server-context";
import { monthsError, monthsHeaders, monthsOwner } from "../../../../../lib/months-http";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** Post-#240 audit CP25: the owner asks the worker to try again a closed month's copy it gave up on (same version). */
export async function POST(request: Request) {
  const checked = await monthsOwner(request, true);
  if (checked.error !== undefined) return checked.error;
  const body = strictObjectBody(await request.json().catch(() => null), ["locationId", "month"]);
  if (body === null || typeof body.locationId !== "string" || !uuid.test(body.locationId) || typeof body.month !== "string" || !/^\d{4}-\d{2}-01$/u.test(body.month))
    return Response.json({ error: "invalid_request" }, { status: 400, headers: monthsHeaders });
  try { return Response.json(await retryMonthCopy(policyPool(), checked.current.session.session.id, body.locationId, body.month), { headers: monthsHeaders }); }
  catch (error) { return monthsError(error); }
}
