import { removeAccountant, updateAccountant } from "@bm/database";
import { requireSameOrigin, strictObjectBody } from "../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../lib/server-context";
import { enrollmentRateLimit } from "../../../../../lib/enrollment-http";
import { accountantHeaders as headers, accountantMutationError, canManageAccountants, parseAccountantScope } from "../../../../../lib/accountant-http";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
type Params = { readonly params: Promise<{ readonly id: string }> };

async function owner(request: Request, operation: "enrollment.invitation.rotate" | "enrollment.invitation.revoke") {
  if (!requireSameOrigin(request)) return { error: Response.json({ error: "forbidden" }, { status: 403, headers }) };
  const current = await authenticatedContext().catch(() => null);
  if (current === null) return { error: Response.json({ error: "unauthenticated" }, { status: 401, headers }) };
  const limited = enrollmentRateLimit(request, operation, current);
  if (limited !== null) return { error: limited };
  if (!canManageAccountants(current.policy)) return { error: Response.json({ error: "forbidden" }, { status: 403, headers }) };
  return { current };
}

/** The owner changes where the accountant may look and what he may open. */
export async function PATCH(request: Request, { params }: Params) {
  const { id } = await params;
  const checked = await owner(request, "enrollment.invitation.rotate");
  if (checked.error !== undefined) return checked.error;
  const body = strictObjectBody(await request.json().catch(() => null), ["version", "legalEntities", "locations", "areas", "showPayRates", "endsOn"]);
  const scope = body === null ? null : parseAccountantScope(body);
  if (!uuid.test(id) || body === null || scope === null || typeof body.version !== "number" || !Number.isInteger(body.version) || body.version < 1) {
    return Response.json({ error: "invalid_request" }, { status: 400, headers });
  }
  try { return Response.json(await updateAccountant(policyPool(), { sessionId: checked.current.session.session.id, id, version: body.version, scope }), { headers }); }
  catch (error) { return accountantMutationError(error); }
}

/** The owner removes the accountant or withdraws the invitation. */
export async function DELETE(request: Request, { params }: Params) {
  const { id } = await params;
  const checked = await owner(request, "enrollment.invitation.revoke");
  if (checked.error !== undefined) return checked.error;
  const version = Number(new URL(request.url).searchParams.get("version"));
  if (!uuid.test(id) || !Number.isInteger(version) || version < 1) return Response.json({ error: "invalid_request" }, { status: 400, headers });
  try { return Response.json(await removeAccountant(policyPool(), { sessionId: checked.current.session.session.id, id, version }), { headers }); }
  catch (error) { return accountantMutationError(error); }
}
