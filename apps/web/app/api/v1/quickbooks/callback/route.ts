import { createHash } from "node:crypto";
import { finishQuickbooksConnect, saveQuickbooksConnection } from "@bm/database";
import { exchangeCode, openQuickbooks, QuickbooksApi, QuickbooksError, sealQuickbooks } from "@bm/integrations";
import { failureText, quickbooksSecret, quickbooksUrls, redirectUri } from "../../../../../lib/quickbooks";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";

export const runtime = "nodejs";

/**
 * Intuit sends him back here after he signs in (the Redirect URI the owner adds in Intuit's portal). The sign-in request
 * must be his and fresh; the code becomes tokens, kept encrypted.
 */
export async function GET(request: Request) {
  const back = (q: string) => new Response(null, { status: 303, headers: { location: new URL(`/accountant/quickbooks?${q}`, request.url).toString(), "cache-control": "no-store" } });
  const current = await authenticatedContext();
  if (current === null) return Response.redirect(new URL("/sign-in", request.url), 303);
  const p = new URL(request.url).searchParams;
  const state = p.get("state") ?? "", code = p.get("code") ?? "", realm = p.get("realmId") ?? "";
  if (p.get("error") !== null) return back("error=" + encodeURIComponent("QuickBooks sign-in was cancelled."));
  if (!/^[A-Za-z0-9_-]{20,100}$/u.test(state) || code.length < 4 || code.length > 2000 || !/^\d{1,30}$/u.test(realm)) {
    return back("error=" + encodeURIComponent("QuickBooks sent back an incomplete answer. Try Connect again."));
  }
  const sessionId = current.session.session.id;
  try {
    const started = await finishQuickbooksConnect(policyPool(), sessionId, createHash("sha256").update(state).digest("hex"));
    const urls = quickbooksUrls(), secret = quickbooksSecret();
    const tokens = await exchangeCode(fetch, urls, started.client_id, openQuickbooks(secret, started.client_secret_enc), code, redirectUri());
    const company = await new QuickbooksApi(fetch, urls.api(started.environment), realm, tokens.access).companyName().catch(() => null);
    await saveQuickbooksConnection(policyPool(), { sessionId, locationId: started.location_id, environment: started.environment, realmId: realm, company,
      accessEnc: sealQuickbooks(secret, tokens.access), refreshEnc: sealQuickbooks(secret, tokens.refresh), accessExpires: tokens.accessExpires, refreshExpires: tokens.refreshExpires });
    return back(`connected=${started.location_id}&location=${started.location_id}`);
  } catch (error) {
    return back("error=" + encodeURIComponent(error instanceof QuickbooksError && error.kind === "auth" ? "QuickBooks refused the sign-in. Ask the owner to check the keys and the Redirect URI." : failureText(error)));
  }
}
