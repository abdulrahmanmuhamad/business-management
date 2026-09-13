import { approveSupportGrant } from "@bm/database";
import { commandErrorResponse, idempotencyKey, requireSameOrigin, strictObjectBody, uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

export async function POST(request: Request, context: { params: Promise<{ grantId: string }> }) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (current.policy.tenantId === undefined) return Response.json({ error: "not_found" }, { status: 404 });
  const commandKey = idempotencyKey(request);
  const body = strictObjectBody(await request.json().catch(() => null), ["expectedVersion"]);
  if (commandKey === null || body === null || !Number.isInteger(body.expectedVersion) || Number(body.expectedVersion) < 1) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  const { grantId } = await context.params;
  if (uuidString(grantId) === null) return Response.json({ error: "invalid_request" }, { status: 400 });
  try {
    await approveSupportGrant(policyPool(), {
      tenantId: current.policy.tenantId,
      grantId,
      ownerUserId: current.session.user.id,
      authMethod: current.session.session.authMethod,
      expectedVersion: Number(body.expectedVersion),
      idempotencyKey: commandKey
    });
    return Response.json({ grantId, status: "approved" });
  } catch (error) {
    return commandErrorResponse(error);
  }
}
