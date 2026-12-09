import { customerSetupGET } from "../../../../../../lib/customer-routes";
export async function GET(request: Request, context: { readonly params: Promise<{ readonly setupId: string }> }) {
  const { setupId } = await context.params;
  return customerSetupGET(request, setupId);
}
