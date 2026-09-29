import { businessAuthHandler, createDefaultOtpRequestDeadline } from "../../../../../lib/auth";
import { requireSameOrigin, strictObjectBody } from "../../../../../lib/api-security";
import { enrollmentHeaders as headers, enrollmentRateLimit } from "../../../../../lib/enrollment-http";
import { readBoundedOtpJson } from "../../../../../lib/otp-envelope";

export async function POST(request: Request) {
  const deadline = createDefaultOtpRequestDeadline();
  const limited = enrollmentRateLimit(request, "enrollment.otp"); if (limited !== null) return limited;
  if (!requireSameOrigin(request)) return Response.json({ success: true }, { headers });
  const body = strictObjectBody(await readBoundedOtpJson(request, deadline).catch(() => null), ["token", "email"]);
  if (typeof body?.token !== "string" || typeof body?.email !== "string") return Response.json({ success: true }, { headers });
  try {
    const target = new URL("/api/auth/email-otp/send-verification-otp", request.url);
    const response = await businessAuthHandler(new Request(target, { method: "POST", headers: request.headers,
      body: JSON.stringify({ email: body.email, type: "sign-in" }) }), body.token, deadline);
    const responseHeaders = new Headers(response.headers);
    responseHeaders.set("Cache-Control", "private, no-store");
    responseHeaders.set("Pragma", "no-cache");
    return new Response(response.body, { status: response.status, headers: responseHeaders });
  } catch { return Response.json({ success: true }, { headers }); }
}
