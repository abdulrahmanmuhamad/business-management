import { customerLifecyclePOST } from "../../../../../../../lib/customer-routes";
export async function POST(request: Request, context: { readonly params: Promise<{ readonly tenantId: string }> }) {
  const { tenantId } = await context.params;
  return customerLifecyclePOST(request, tenantId);
}
