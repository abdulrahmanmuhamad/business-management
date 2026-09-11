import { permissionActions, type PermissionAction } from "@bm/domain";
import { requestSupportGrant } from "@bm/database";
import { objectBody, requireSameOrigin, stringArray } from "../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../lib/server-context";

export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  if (!current.policy.platformAdministrator) return Response.json({ error: "forbidden" }, { status: 403 });
  const body = objectBody(await request.json().catch(() => null));
  const locations = stringArray(body?.locations), features = stringArray(body?.features),
    actions = stringArray(body?.actions), fields = stringArray(body?.fields);
  if (body === null || typeof body.tenantId !== "string" || !["READ_ONLY", "FULL"].includes(String(body.mode)) ||
      locations === null || features === null || actions === null || fields === null ||
      !actions.every((action) => permissionActions.includes(action as PermissionAction)) ||
      typeof body.startsAt !== "string" || typeof body.endsAt !== "string") {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  try {
    const grantId = await requestSupportGrant(policyPool(), {
      tenantId: body.tenantId,
      administratorUserId: current.session.user.id,
      mode: body.mode as "READ_ONLY" | "FULL",
      locations, features, actions: actions as PermissionAction[], fields,
      startsAt: new Date(body.startsAt), endsAt: new Date(body.endsAt),
      ...(typeof body.supersedesGrantId === "string" ? { supersedesGrantId: body.supersedesGrantId } : {})
    });
    return Response.json({ grantId, status: "requested" }, { status: 201 });
  } catch {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
}
