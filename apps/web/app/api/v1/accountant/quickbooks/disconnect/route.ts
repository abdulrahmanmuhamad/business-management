import { disconnectQuickbooks } from "@bm/database";
import { requireSameOrigin } from "../../../../../../lib/api-security";
import { revokeAll } from "../../../../../../lib/quickbooks";
import { policyPool } from "../../../../../../lib/server-context";
import { fail, jsonBody, reply, sessionOf, uuidPattern } from "../_shared";

/** POST {location_id}: forget this location's QuickBooks company here and at Intuit. */
export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return reply(403, { message: "Request origin is not allowed." });
  const sessionId = await sessionOf();
  if (sessionId === null) return reply(401, { message: "Sign in first." });
  const body = await jsonBody(request);
  if (body === null || typeof body.location_id !== "string" || !uuidPattern.test(body.location_id)) return reply(400, { message: "Pick a location." });
  try {
    await revokeAll([await disconnectQuickbooks(policyPool(), sessionId, body.location_id)]);
    return reply(200, { ok: true });
  } catch (error) { return fail(error); }
}
