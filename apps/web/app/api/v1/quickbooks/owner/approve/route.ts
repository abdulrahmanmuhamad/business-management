import { approveQuickbooksCompany } from "@bm/database";
import { requireSameOrigin } from "../../../../../../lib/api-security";
import { policyPool } from "../../../../../../lib/server-context";
import { fail, jsonBody, reply, sessionOf, uuidPattern } from "../../../accountant/quickbooks/_shared";

/** POST {location_id, realm_id}: the owner approves the QuickBooks company connected to a location (he names its id so he approves what he saw). */
export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return reply(403, { message: "Request origin is not allowed." });
  const sessionId = await sessionOf();
  if (sessionId === null) return reply(401, { message: "Sign in first." });
  const body = await jsonBody(request);
  if (body === null || typeof body.location_id !== "string" || !uuidPattern.test(body.location_id) || typeof body.realm_id !== "string" || !/^[0-9]{1,30}$/.test(body.realm_id)) {
    return reply(400, { message: "Pick a location." });
  }
  try { return reply(200, await approveQuickbooksCompany(policyPool(), sessionId, body.location_id, body.realm_id)); } catch (error) { return fail(error); }
}
