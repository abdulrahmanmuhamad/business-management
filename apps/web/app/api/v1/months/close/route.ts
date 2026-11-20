import { closeMonthAgain } from "@bm/database";
import { strictObjectBody } from "../../../../../lib/api-security";
import { policyPool } from "../../../../../lib/server-context";
import { monthsError, monthsHeaders, monthsOwner } from "../../../../../lib/months-http";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The owner closes a reopened month again. */
export async function POST(request: Request) {
  const checked = await monthsOwner(request, true);
  if (checked.error !== undefined) return checked.error;
  const body = strictObjectBody(await request.json().catch(() => null), ["reopeningId"]);
  if (body === null || typeof body.reopeningId !== "string" || !uuid.test(body.reopeningId)) return Response.json({ error: "invalid_request" }, { status: 400, headers: monthsHeaders });
  try { return Response.json(await closeMonthAgain(policyPool(), checked.current.session.session.id, body.reopeningId), { headers: monthsHeaders }); }
  catch (error) { return monthsError(error); }
}
