import { databaseErrorCode, readSetupReadiness } from "@bm/database";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";
import { requireSameOriginRead, uuidString } from "../../../../lib/api-security";

const headers = { "cache-control": "no-store, private" };

/**
 * GET /api/v1/setup-readiness?location=<id>&location=<id>… (FX-08): one bounded read for up to 50 locations, so a
 * seven-location list costs one request. Locations the person may not set up are left out without saying why.
 */
export async function GET(request: Request) {
  if (!requireSameOriginRead(request)) return Response.json({ code: "FORBIDDEN", message: "Not allowed." }, { status: 403, headers });
  const current = await authenticatedContext();
  if (current === null || current.policy.supportGrantId !== undefined) return Response.json({ code: "UNAUTHENTICATED", message: "Sign in again." }, { status: 401, headers });
  const ids = new URL(request.url).searchParams.getAll("location").map((value) => uuidString(value));
  if (ids.length === 0 || ids.length > 50 || ids.some((id) => id === null)) return Response.json({ code: "INVALID_REQUEST", message: "Choose up to 50 locations." }, { status: 400, headers });
  try {
    return Response.json(await readSetupReadiness(policyPool(), current.session.session.id, ids as string[]), { headers });
  } catch (error) {
    if (databaseErrorCode(error) === "BM404") return Response.json({ code: "NOT_FOUND", message: "This is not available to you." }, { status: 404, headers });
    return Response.json({ code: "UNAVAILABLE", message: "Setup status is unavailable right now." }, { status: 503, headers });
  }
}
