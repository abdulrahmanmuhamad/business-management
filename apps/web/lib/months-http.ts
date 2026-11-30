import { databaseErrorCode, databaseErrorConstraint } from "@bm/database";
import { enrollmentHeaders } from "./enrollment-http";
import { requireSameOrigin, requireSameOriginRead } from "./api-security";
import { authenticatedContext } from "./server-context";
import { canManageAccountants } from "./accountant-http";

/** Closing months (owner, 19 Nov 2026; migration 166): only the primary owner opens the Months page and reopens. */
export const monthsHeaders = enrollmentHeaders;

export async function monthsOwner(request: Request, write: boolean) {
  if (!(write ? requireSameOrigin(request) : requireSameOriginRead(request))) return { error: Response.json({ error: "forbidden" }, { status: 403, headers: monthsHeaders }) };
  const current = await authenticatedContext().catch(() => null);
  if (current === null) return { error: Response.json({ error: "unauthenticated" }, { status: 401, headers: monthsHeaders }) };
  if (!canManageAccountants(current.policy)) return { error: Response.json({ error: "forbidden", message: "Only the owner can do this." }, { status: 403, headers: monthsHeaders }) };
  return { current };
}

export function monthsError(error: unknown): Response {
  const code = databaseErrorCode(error), constraint = databaseErrorConstraint(error);
  const reply = (status: number, body: Record<string, string>) => Response.json(body, { status, headers: monthsHeaders });
  if (constraint === "month_reopen_passkey") return reply(403, { error: "passkey", message: "Confirm with your passkey to reopen a month." });
  // Post-#227 audit F02 (migration 209): the closed version is kept first. 425 Too Early: the page waits and asks again.
  if (constraint === "month_copy_pending") return reply(425, { error: "copy_pending",
    message: "The closed copy of this month is still being saved. It takes about a minute; the page will try again." });
  // Post-#240 audit CP25 (migration 223): the worker gave up on the copy; the owner can try it again from the Months page.
  if (constraint === "month_copy_stuck") return reply(409, { error: "copy_stuck",
    message: "The closed copy of this month could not be saved. Use \"Try saving the copy again\" on the Months page, then reopen." });
  if (constraint === "month_not_closed") return reply(409, { error: "not_closed", message: "That month is not closed, or it is already open for fixes." });
  if (code === "BM404") return reply(404, { error: "not_found", message: "That station was not found." });
  if (code === "BM422") return reply(400, { error: "invalid_request", message: "Write why you are reopening it (at least 3 characters)." });
  return reply(403, { error: "forbidden", message: "Only the owner can do this." });
}

