import { pncRoute } from "../../../../../../../../lib/pnc-routes";
export function GET(request: Request, context: Parameters<typeof pncRoute>[1]) { return pncRoute(request, context, "report_history"); }
