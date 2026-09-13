import { authenticatedContext } from "../../../../../lib/server-context";

export async function GET() {
  const current = await authenticatedContext();
  if (current === null) return Response.json({ error: "unauthenticated" }, { status: 401 });
  return Response.json({ locations: current.policy.pending ? [] : current.policy.locations });
}
