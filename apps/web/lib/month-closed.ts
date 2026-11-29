import { databaseErrorConstraint } from "@bm/database";

/** Closing months (owner, 19 Nov 2026; migration 166): the message every page shows when its month is closed. */
export const monthClosedMessage = "This month is closed. Only the owner can reopen it (Reports, Months).";
export const payClosedMonthMessage = (month: string) =>
  `This would change pay in ${month}, which is closed (pay is worked out by the Monday-to-Sunday week). Only the owner can reopen it (Reports, Months).`;

/** A 409 with the closed-month message when the database refused a change because its month is closed; otherwise null. */
export function monthClosedResponse(error: unknown): Response | null {
  const constraint = databaseErrorConstraint(error);
  // Post-#227 audit F03 (migration 208): pay is worked out by Monday-to-Sunday week, so a change can reach the closed
  // month before (or after) through a shared week.
  if (constraint === "pay_closed_month_effect") {
    const detail = typeof (error as { detail?: unknown } | null)?.detail === "string" ? (error as { detail: string }).detail : "a closed month";
    return Response.json({ error: "MONTH_CLOSED", code: "MONTH_CLOSED", message: payClosedMonthMessage(detail) }, { status: 409, headers: { "Cache-Control": "no-store" } });
  }
  if (constraint !== "month_closed") return null;
  return Response.json({ error: "MONTH_CLOSED", code: "MONTH_CLOSED", message: monthClosedMessage }, { status: 409, headers: { "Cache-Control": "no-store" } });
}
