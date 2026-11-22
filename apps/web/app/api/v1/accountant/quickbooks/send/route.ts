import { requireSameOrigin } from "../../../../../../lib/api-security";
import { sendForAccountant } from "../../../../../../lib/quickbooks";
import { fail, jsonBody, monthPattern, reply, sessionOf, uuidPattern } from "../_shared";

export const runtime = "nodejs";
export const maxDuration = 300;

/** POST {location_id, month, kind: month|change, approved_plan_hash?}: sends the month (or the change after a reopen) to QuickBooks. */
export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return reply(403, { message: "Request origin is not allowed." });
  const sessionId = await sessionOf();
  if (sessionId === null) return reply(401, { message: "Sign in first." });
  const body = await jsonBody(request);
  if (body === null || typeof body.location_id !== "string" || !uuidPattern.test(body.location_id) || typeof body.month !== "string"
      || !monthPattern.test(body.month) || (body.kind !== "month" && body.kind !== "change") || (body.approved_plan_hash !== undefined && (typeof body.approved_plan_hash !== "string" || !/^[0-9a-f]{64}$/.test(body.approved_plan_hash)))) return reply(400, { message: "Something in the request was not right." });
  try {
    return reply(200, await sendForAccountant(sessionId, body.location_id, body.month, body.kind, body.approved_plan_hash as string | undefined));
  } catch (error) { return fail(error); }
}
