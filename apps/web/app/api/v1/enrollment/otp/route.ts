import { enrollmentTokenAllowsEmail } from "@bm/database";
import { businessAuthHandler } from "../../../../../lib/auth";
import { requireSameOrigin, strictObjectBody } from "../../../../../lib/api-security";
import { policyPool } from "../../../../../lib/server-context";

const headers = { "Cache-Control": "private, no-store", Pragma: "no-cache" };
export async function POST(request: Request) {
  if (!requireSameOrigin(request)) return Response.json({ success: true }, { headers });
  const body = strictObjectBody(await request.json().catch(() => null), ["token", "email"]);
  if (typeof body?.token !== "string" || typeof body?.email !== "string") return Response.json({ success: true }, { headers });
  try {
    if (!(await enrollmentTokenAllowsEmail(policyPool(), body.token, body.email))) return Response.json({ success: true }, { headers });
    const target = new URL("/api/auth/email-otp/send-verification-otp", request.url);
    const response = await businessAuthHandler(new Request(target, { method: "POST", headers: request.headers,
      body: JSON.stringify({ email: body.email, type: "sign-in" }) }));
    const responseHeaders = new Headers(response.headers);
    responseHeaders.set("Cache-Control", "private, no-store");
    responseHeaders.set("Pragma", "no-cache");
    return new Response(response.body, { status: response.status, headers: responseHeaders });
  } catch { return Response.json({ success: true }, { headers }); }
}
