import { markAccountantChangesUnseen } from "@bm/database";
import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

/** "Mark as unread" (owner, 23 Nov 2026; Codex NTF-05): { ids: [change id, …] }. Removes his own read marks. */
export async function POST(request: Request) {
  const json = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store, private" } });
  if (!requireSameOrigin(request)) return json(403, { code: "FORBIDDEN" });
  const current = await authenticatedContext();
  if (current === null) return json(401, { code: "UNAUTHENTICATED" });
  const body = await request.json().catch(() => null) as { ids?: unknown } | null;
  const ids = Array.isArray(body?.ids) ? body.ids.map(uuidString) : [];
  if (ids.length === 0 || ids.length > 200 || ids.some(id => id === null)) return json(400, { code: "INVALID_REQUEST" });
  try {
    return json(200, await markAccountantChangesUnseen(policyPool(), current.session.session.id, ids as string[]));
  } catch (error) {
    return (error as { code?: string }).code === "BM403" ? json(403, { code: "FORBIDDEN" }) : json(503, { code: "UNAVAILABLE" });
  }
}
