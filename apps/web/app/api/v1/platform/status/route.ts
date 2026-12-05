import { platformStatusGET } from "../../../../../lib/platform-routes";
export async function GET(request: Request) { return platformStatusGET(request); }
