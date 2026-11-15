import { salesHistoryDELETE } from "../../../../../lib/landing-routes";

export async function DELETE(request: Request, context: { params: Promise<{ uploadId: string }> }) {
  return salesHistoryDELETE(request, context.params);
}
