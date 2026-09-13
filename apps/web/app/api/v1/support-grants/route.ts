import { permissionActions, type PermissionAction } from "@bm/domain";
import { requestSupportGrant } from "@bm/database";
import { commandErrorResponse, idempotencyKey, requireSameOrigin, strictObjectBody, stringArray, uuidString } from "../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (!current.policy.platformAdministrator) return Response.json({ error: "forbidden" }, { status: 403 });
  const commandKey = idempotencyKey(request);
  const body = strictObjectBody(await request.json().catch(() => null), [
    "tenantId", "mode", "locations", "features", "actions", "fields", "startsAt", "endsAt",
    "supersedesGrantId", "supersedesExpectedVersion"
  ]);
  const locations = stringArray(body?.locations), features = stringArray(body?.features),
    actions = stringArray(body?.actions), fields = stringArray(body?.fields);
  const tenantId = uuidString(body?.tenantId);
  if (commandKey === null || body === null || tenantId === null || !["READ_ONLY", "FULL"].includes(String(body.mode)) ||
      locations === null || features === null || actions === null || fields === null ||
      locations.length === 0 || features.length === 0 || actions.length === 0 ||
      new Set(locations).size !== locations.length ||
      locations.some((location) => uuidString(location) === null) ||
      !actions.every((action) => permissionActions.includes(action as PermissionAction)) ||
      typeof body.startsAt !== "string" || typeof body.endsAt !== "string" ||
      (body.supersedesGrantId !== undefined && uuidString(body.supersedesGrantId) === null) ||
      (body.supersedesExpectedVersion !== undefined &&
        (!Number.isInteger(body.supersedesExpectedVersion) || Number(body.supersedesExpectedVersion) < 1)) ||
      ((body.supersedesGrantId === undefined) !== (body.supersedesExpectedVersion === undefined))) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  try {
    const grantId = await requestSupportGrant(policyPool(), {
      tenantId,
      administratorUserId: current.session.user.id,
      mode: body.mode as "READ_ONLY" | "FULL",
      locations, features, actions: actions as PermissionAction[], fields,
      startsAt: new Date(body.startsAt), endsAt: new Date(body.endsAt),
      ...(typeof body.supersedesGrantId === "string" ? {
        supersedesGrantId: body.supersedesGrantId,
        supersedesExpectedVersion: Number(body.supersedesExpectedVersion)
      } : {}),
      idempotencyKey: commandKey
    });
    return Response.json({ grantId, status: "requested" }, { status: 201 });
  } catch (error) {
    return commandErrorResponse(error, "invalid_request");
  }
}
