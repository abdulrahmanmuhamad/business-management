import { databaseErrorCode, readMonthChecklist } from "@bm/database";
import { policyPool } from "../../../../../lib/server-context";
import { monthsError, monthsHeaders, monthsOwner } from "../../../../../lib/months-http";

/** FX-11: GET /api/v1/months/checklist?month=YYYY-MM-01 — what is still missing in an open month, per location. */
export async function GET(request: Request) {
  const checked = await monthsOwner(request, false);
  if (checked.error !== undefined) return checked.error;
  const month = new URL(request.url).searchParams.get("month") ?? "";
  if (!/^\d{4}-\d{2}-01$/u.test(month)) return Response.json({ error: "invalid", message: "Choose a month." }, { status: 400, headers: monthsHeaders });
  try { return Response.json(await readMonthChecklist(policyPool(), checked.current.session.session.id, month), { headers: monthsHeaders }); }
  catch (error) {
    if (databaseErrorCode(error) === "BM422") return Response.json({ error: "invalid", message: "Choose a month that has started." }, { status: 400, headers: monthsHeaders });
    return monthsError(error);
  }
}
