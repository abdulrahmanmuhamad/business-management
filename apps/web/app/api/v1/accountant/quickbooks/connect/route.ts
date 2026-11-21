import { createHash, randomBytes } from "node:crypto";
import { startQuickbooksConnect } from "@bm/database";
import { authorizeUrl } from "@bm/integrations";
import { failureText, quickbooksUrls, redirectUri } from "../../../../../../lib/quickbooks";
import { policyPool } from "../../../../../../lib/server-context";
import { sessionOf, uuidPattern } from "../_shared";

/** GET ?location=…: "Connect QuickBooks" sends him to Intuit's sign-in for that location's company. */
export async function GET(request: Request) {
  const back = (q: string) => Response.redirect(new URL(`/accountant/quickbooks?${q}`, request.url), 303);
  const sessionId = await sessionOf();
  if (sessionId === null) return Response.redirect(new URL("/sign-in", request.url), 303);
  const location = new URL(request.url).searchParams.get("location") ?? "";
  if (!uuidPattern.test(location)) return back("error=" + encodeURIComponent("Pick a location."));
  const state = randomBytes(32).toString("base64url");
  try {
    const app = await startQuickbooksConnect(policyPool(), sessionId, location, createHash("sha256").update(state).digest("hex"));
    return new Response(null, { status: 303, headers: { location: authorizeUrl(quickbooksUrls(), app.client_id, redirectUri(), state), "cache-control": "no-store" } });
  } catch (error) {
    return back("error=" + encodeURIComponent(failureText(error)));
  }
}
