import { problemReportsGET } from "../../../../../lib/platform-routes";
export async function GET(request: Request) { return problemReportsGET(request); }
