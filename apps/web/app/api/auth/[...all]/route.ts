import { businessAuthHandler } from "../../../../lib/auth";
import { projectPasskeyResponse } from "../../../../lib/passkey-response";

export async function POST(request: Request) {
  return projectPasskeyResponse(request, await businessAuthHandler(request));
}

export async function GET(request: Request) {
  return projectPasskeyResponse(request, await businessAuthHandler(request));
}
