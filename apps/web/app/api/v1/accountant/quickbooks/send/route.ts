import { requireSameOrigin } from "../../../../../../lib/api-security";
import { sendForAccountant } from "../../../../../../lib/quickbooks";
import { fail, jsonBody, monthPattern, reply, sessionOf, uuidPattern } from "../_shared";

export const runtime = "nodejs";
export const maxDuration = 300;

/** POST {location_id, month, kind: month|change}: sends the month (or the change after a reopen) to QuickBooks. */
export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return reply(403, { message: "Request origin is not allowed." });
  const sessionId = await sessionOf();
  if (sessionId === null) return reply(401, { message: "Sign in first." });
  const body = await jsonBody(request);
  if (body === null || typeof body.location_id !== "string" || !uuidPattern.test(body.location_id) || typeof body.month !== "string"
      || !monthPattern.test(body.month) || (body.kind !== "month" && body.kind !== "change")) return reply(400, { message: "Something in the request was not right." });
  try {
    return reply(200, await sendForAccountant(sessionId, body.location_id, body.month, body.kind));
  } catch (error) { return fail(error); }
}
