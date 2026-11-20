import { readMonthsOverview } from "@bm/database";
import { policyPool } from "../../../../lib/server-context";
import { monthsError, monthsHeaders, monthsOwner } from "../../../../lib/months-http";

/** Reports → Months: every station's months and whether each is open, closed or reopened. */
export async function GET(request: Request) {
  const checked = await monthsOwner(request, false);
  if (checked.error !== undefined) return checked.error;
  // A passkey sign-in in the last 8 minutes already confirms the owner: the page then skips the extra passkey prompt.
  const session = checked.current.session.session as { readonly authMethod?: string; readonly authenticatedAt?: Date | string };
  const passkeyFresh = session.authMethod === "passkey" && session.authenticatedAt !== undefined && Date.now() - new Date(session.authenticatedAt).getTime() < 8 * 60_000;
  try { return Response.json({ ...await readMonthsOverview(policyPool(), checked.current.session.session.id), passkey_fresh: passkeyFresh }, { headers: monthsHeaders }); }
  catch (error) { return monthsError(error); }
}
