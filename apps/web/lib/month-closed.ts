import { databaseErrorConstraint } from "@bm/database";

/** Closing months (owner, 19 Nov 2026; migration 166): the message every page shows when its month is closed. */
export const monthClosedMessage = "This month is closed. Only the owner can reopen it (Reports, Months).";

/** A 409 with the closed-month message when the database refused a change because its month is closed; otherwise null. */
export function monthClosedResponse(error: unknown): Response | null {
  if (databaseErrorConstraint(error) !== "month_closed") return null;
  return Response.json({ error: "MONTH_CLOSED", code: "MONTH_CLOSED", message: monthClosedMessage }, { status: 409, headers: { "Cache-Control": "no-store" } });
}
