import { readAccountantActivity } from "@bm/database";
import { requireSameOriginRead } from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";
import { accountantHeaders as headers, accountantMutationError, canManageAccountants } from "../../../../../../lib/accountant-http";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** "What he looked at": the accountant's recent views and downloads, for the owner. */
export async function GET(request: Request, { params }: { readonly params: Promise<{ readonly id: string }> }) {
  const { id } = await params;
  if (!requireSameOriginRead(request)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  const current = await authenticatedContext().catch(() => null);
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401, headers });
  if (!canManageAccountants(current.policy) || !uuid.test(id)) return Response.json({ error: "forbidden" }, { status: 403, headers });
  try { return Response.json(await readAccountantActivity(policyPool(), current.session.session.id, id, 50), { headers }); }
  catch (error) { return accountantMutationError(error); }
}
