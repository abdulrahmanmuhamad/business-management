import { resolveIntent } from "../../../../../../lib/draft-routes";

export async function PATCH(request: Request, context: { params: Promise<{ intentId: string }> }) {
  return resolveIntent(request, (await context.params).intentId);
}
