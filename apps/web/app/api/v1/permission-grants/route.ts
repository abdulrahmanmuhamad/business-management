import {
  permissionActions, permissionFeatures, type EffectiveGrant, type PermissionAction, type PermissionFeature
} from "@bm/domain";
import { delegatePermission } from "@bm/database";
import {
  commandErrorResponse, idempotencyKey, requireSameOrigin, strictObjectBody, stringArray, uuidString
} from "../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (current.policy.tenantId === undefined) return Response.json({ error: "not_found" }, { status: 404 });
  const commandKey = idempotencyKey(request);
  const body = strictObjectBody(await request.json().catch(() => null), ["subjectMembershipId", "grant"]);
  const grant = strictObjectBody(body?.grant, ["locationId", "feature", "actions", "fields", "canDelegate"]);
  const actions = stringArray(grant?.actions), fields = stringArray(grant?.fields);
  const locationId = grant?.locationId === null ? null : uuidString(grant?.locationId);
  if (commandKey === null || body === null || grant === null || uuidString(body.subjectMembershipId) === null ||
      locationId === null && grant.locationId !== null ||
      !permissionFeatures.includes(grant.feature as PermissionFeature) || actions === null || fields === null ||
      actions.length === 0 || !actions.every((action) => permissionActions.includes(action as PermissionAction)) ||
      typeof grant.canDelegate !== "boolean") {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  const effectiveGrant: EffectiveGrant = {
    locationId, feature: grant.feature as PermissionFeature, actions: actions as PermissionAction[],
    fields, canDelegate: grant.canDelegate
  };
  try {
    const grantId = await delegatePermission(policyPool(), {
      tenantId: current.policy.tenantId, actorUserId: current.session.user.id,
      subjectMembershipId: body.subjectMembershipId as string, grant: effectiveGrant,
      idempotencyKey: commandKey
    });
    return Response.json({ grantId }, { status: 201 });
  } catch (error) {
    return commandErrorResponse(error);
  }
}
