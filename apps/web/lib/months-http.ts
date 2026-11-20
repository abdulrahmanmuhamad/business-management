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
  if (constraint === "month_not_closed") return reply(409, { error: "not_closed", message: "That month is not closed, or it is already open for fixes." });
  if (code === "BM422") return reply(400, { error: "invalid_request", message: "Write why you are reopening it (at least 3 characters)." });
  return reply(403, { error: "forbidden", message: "Only the owner can do this." });
}

