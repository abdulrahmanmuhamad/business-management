import { messagePostsGET, messagePostsPOST } from "../../../../../lib/message-routes";

export const runtime = "nodejs";
export const GET = messagePostsGET;
export const POST = messagePostsPOST;
