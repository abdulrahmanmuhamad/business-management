import { revokePermission } from "@bm/database";
import {
  commandErrorResponse, idempotencyKey, requireSameOrigin, strictObjectBody, uuidString
} from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";

export async function POST(request: Request, context: { params: Promise<{ grantId: string }> }) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (current.policy.tenantId === undefined) return Response.json({ error: "not_found" }, { status: 404 });
  const { grantId } = await context.params;
  const commandKey = idempotencyKey(request);
  const body = strictObjectBody(await request.json().catch(() => null), ["expectedVersion"]);
  if (uuidString(grantId) === null || commandKey === null || body === null ||
      !Number.isInteger(body.expectedVersion) || Number(body.expectedVersion) < 1) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  try {
    const result = await revokePermission(policyPool(), {
      tenantId: current.policy.tenantId, actorUserId: current.session.user.id, grantId,
      expectedVersion: Number(body.expectedVersion), idempotencyKey: commandKey
    });
    return Response.json(result);
  } catch (error) {
    return commandErrorResponse(error);
  }
}
