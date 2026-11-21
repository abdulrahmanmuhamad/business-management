import { saveQuickbooksApp } from "@bm/database";
import { sealQuickbooks } from "@bm/integrations";
import { requireSameOrigin } from "../../../../../lib/api-security";
import { quickbooksSecret, revokeAll } from "../../../../../lib/quickbooks";
import { policyPool } from "../../../../../lib/server-context";
import { fail, jsonBody, reply, sessionOf } from "../../accountant/quickbooks/_shared";

/** POST {environment, client_id, client_secret?}: the owner's Intuit app keys (owner, 21 Nov 2026). */
export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return reply(403, { message: "Request origin is not allowed." });
  const sessionId = await sessionOf();
  if (sessionId === null) return reply(401, { message: "Sign in first." });
  const body = await jsonBody(request);
  const secret = typeof body?.client_secret === "string" ? body.client_secret.trim() : "";
  const clientId = typeof body?.client_id === "string" ? body.client_id.trim() : "";
  if (body === null || (body.environment !== "sandbox" && body.environment !== "production") || (clientId !== "" && !/^[A-Za-z0-9._-]{8,200}$/u.test(clientId))
      || (secret !== "" && !/^[A-Za-z0-9._-]{8,200}$/u.test(secret))) {
    return reply(400, { message: "Paste the Client ID and Client Secret exactly as Intuit shows them." });
  }
  try {
    const saved = await saveQuickbooksApp(policyPool(), { sessionId, environment: body.environment, clientId,
      secretEnc: secret === "" ? null : sealQuickbooks(quickbooksSecret(), secret) });
    await revokeAll(saved.revoke);
    return reply(200, saved.page);
  } catch (error) {
    const code = (error as { constraint?: string }).constraint;
    return code === "qb_secret" ? reply(400, { message: "Paste the Client Secret too (it is needed for a new Client ID)." }) : fail(error);
  }
}
