import { customerProvisionPOST } from "../../../../../../../lib/customer-routes";
export async function POST(request: Request, context: { readonly params: Promise<{ readonly setupId: string }> }) {
  const { setupId } = await context.params;
  return customerProvisionPOST(request, setupId);
}
