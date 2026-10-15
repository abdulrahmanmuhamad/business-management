import { pncRoute } from "../../../../../../../../lib/pnc-routes";
export function POST(request: Request, context: Parameters<typeof pncRoute>[1]) { return pncRoute(request, context, "resolve"); }
