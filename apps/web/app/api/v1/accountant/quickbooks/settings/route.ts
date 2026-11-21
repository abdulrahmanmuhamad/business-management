import { saveQuickbooksSettings } from "@bm/database";
import { requireSameOrigin } from "../../../../../../lib/api-security";
import { policyPool } from "../../../../../../lib/server-context";
import { fail, jsonBody, reply, sessionOf, uuidPattern } from "../_shared";

/** POST {location_id, accounts, entry_per, auto_send}: his account names for a location (owner, 21 Nov 2026). */
export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return reply(403, { message: "Request origin is not allowed." });
  const sessionId = await sessionOf();
  if (sessionId === null) return reply(401, { message: "Sign in first." });
  const body = await jsonBody(request);
  const accounts = body?.accounts;
  if (body === null || typeof body.location_id !== "string" || !uuidPattern.test(body.location_id) || (body.entry_per !== "day" && body.entry_per !== "month")
      || typeof body.auto_send !== "boolean" || typeof accounts !== "object" || accounts === null || Array.isArray(accounts)) {
    return reply(400, { message: "Something in the request was not right." });
  }
  try {
    return reply(200, await saveQuickbooksSettings(policyPool(), { sessionId, locationId: body.location_id,
      accounts: accounts as Record<string, { name: string; id?: string | null }>, entryPer: body.entry_per, autoSend: body.auto_send }));
  } catch (error) { return fail(error); }
}
