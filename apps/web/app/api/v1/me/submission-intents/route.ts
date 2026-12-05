import { listIntents, prepareIntent } from "../../../../../lib/draft-routes";

export async function GET(request: Request) { return listIntents(request); }
export async function POST(request: Request) { return prepareIntent(request); }
