import { customerExportDownloadGET } from "../../../../../../../lib/customer-export-routes";
export const runtime = "nodejs";
export async function GET(request: Request, context: { readonly params: Promise<{ readonly exportId: string }> }) {
  return customerExportDownloadGET(request, (await context.params).exportId);
}
