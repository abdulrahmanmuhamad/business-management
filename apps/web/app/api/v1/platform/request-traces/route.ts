import { requestTracesGET } from "../../../../../lib/platform-routes";
export async function GET(request: Request) { return requestTracesGET(request); }
