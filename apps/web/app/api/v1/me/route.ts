import { authenticatedContext } from "../../../../lib/server-context";

export async function GET() {
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  return Response.json({
    user: { id: current.session.user.id, email: current.session.user.email, name: current.session.user.name },
    pendingAssignment: current.policy.pending,
    platformAdministrator: current.policy.platformAdministrator,
    tenantId: current.policy.tenantId ?? null,
    membership: current.policy.membership ?? null,
    locations: current.policy.locations,
    support: current.policy.supportGrantId === undefined ? null : {
      grantId: current.policy.supportGrantId,
      mode: current.policy.support?.mode
    }
  });
}
