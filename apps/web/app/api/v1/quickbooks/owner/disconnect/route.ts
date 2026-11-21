import { ownerDisconnectQuickbooks } from "@bm/database";
import { requireSameOrigin } from "../../../../../../lib/api-security";
import { revokeAll } from "../../../../../../lib/quickbooks";
import { policyPool } from "../../../../../../lib/server-context";
import { fail, jsonBody, reply, sessionOf, uuidPattern } from "../../../accountant/quickbooks/_shared";

/** POST {location_id}: the owner disconnects a location's QuickBooks company. */
export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return reply(403, { message: "Request origin is not allowed." });
  const sessionId = await sessionOf();
  if (sessionId === null) return reply(401, { message: "Sign in first." });
  const body = await jsonBody(request);
  if (body === null || typeof body.location_id !== "string" || !uuidPattern.test(body.location_id)) return reply(400, { message: "Pick a location." });
  try {
    const r = await ownerDisconnectQuickbooks(policyPool(), sessionId, body.location_id);
    await revokeAll([r.revoke]);
    return reply(200, r.page);
  } catch (error) { return fail(error); }
}
