import { readMonthChanges } from "@bm/database";
import { policyPool } from "../../../../../lib/server-context";
import { monthsError, monthsHeaders, monthsOwner } from "../../../../../lib/months-http";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** Changes made to one station's month after it closed. */
export async function GET(request: Request) {
  const checked = await monthsOwner(request, false);
  if (checked.error !== undefined) return checked.error;
  const url = new URL(request.url), location = url.searchParams.get("location") ?? "", month = url.searchParams.get("month") ?? "";
  if (!uuid.test(location) || !/^\d{4}-\d{2}-01$/u.test(month)) return Response.json({ error: "invalid_request" }, { status: 400, headers: monthsHeaders });
  try { return Response.json(await readMonthChanges(policyPool(), checked.current.session.session.id, location, month), { headers: monthsHeaders }); }
  catch (error) { return monthsError(error); }
}
