import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "../../../../lib/auth";

const handlers = toNextJsHandler(auth);

export const POST = handlers.POST;

export async function GET(request: Request) {
  const response = await handlers.GET(request);
  if (!new URL(request.url).pathname.endsWith("/passkey/list-user-passkeys") || !response.ok) return response;
  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) return Response.json([], { status: response.status });
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return Response.json(payload.map((item) => {
    if (item === null || typeof item !== "object") return {};
    const passkey = item as Record<string, unknown>;
    return {
      id: typeof passkey.id === "string" ? passkey.id : "",
      name: typeof passkey.name === "string" ? passkey.name : null,
      createdAt: passkey.createdAt
    };
  }), { status: response.status, headers });
}
