import { reopenMonth } from "@bm/database";
import { strictObjectBody } from "../../../../../lib/api-security";
import { policyPool } from "../../../../../lib/server-context";
import { monthsError, monthsHeaders, monthsOwner } from "../../../../../lib/months-http";
import { MONTH_REOPEN_RULES, monthReopenLocation, monthReopenMonth } from "../../../../../lib/month-reopen-rules";

/** The owner reopens a closed month at one station or all of them (fresh passkey sign-in, reason). */
export async function POST(request: Request) {
  const checked = await monthsOwner(request, true);
  if (checked.error !== undefined) return checked.error;
  const body = strictObjectBody(await request.json().catch(() => null), ["locationId", "month", "reason", "managersMayFix"]);
  if (body === null || !(body.locationId === null || (typeof body.locationId === "string" && monthReopenLocation.test(body.locationId))) ||
      typeof body.month !== "string" || !monthReopenMonth.test(body.month) || typeof body.reason !== "string" || body.reason.length > MONTH_REOPEN_RULES.reasonMaxLength ||
      typeof body.managersMayFix !== "boolean") return Response.json({ error: "invalid_request" }, { status: 400, headers: monthsHeaders });
  try {
    return Response.json(await reopenMonth(policyPool(), { sessionId: checked.current.session.session.id, locationId: body.locationId === null ? null : body.locationId.toLowerCase(),
      month: body.month, reason: body.reason, managersMayFix: body.managersMayFix }), { headers: monthsHeaders });
  } catch (error) { return monthsError(error); }
}
