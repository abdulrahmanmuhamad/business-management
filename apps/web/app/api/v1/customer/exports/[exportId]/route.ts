import { customerExportGET } from "../../../../../../lib/customer-export-routes";
export async function GET(request: Request, context: { readonly params: Promise<{ readonly exportId: string }> }) {
  return customerExportGET(request, (await context.params).exportId);
}
