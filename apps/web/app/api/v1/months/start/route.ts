import { startMonthClosing } from "@bm/database";
import { policyPool } from "../../../../../lib/server-context";
import { monthsError, monthsHeaders, monthsOwner } from "../../../../../lib/months-http";

/** The owner starts closing months (from this month on) for a business that has not started yet. */
export async function POST(request: Request) {
  const checked = await monthsOwner(request, true);
  if (checked.error !== undefined) return checked.error;
  try { return Response.json(await startMonthClosing(policyPool(), checked.current.session.session.id), { headers: monthsHeaders }); }
  catch (error) { return monthsError(error); }
}
