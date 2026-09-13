import { readCapturedOtp } from "../../../../lib/otp-transport";

export async function GET(request: Request) {
  if (!["test", "ci"].includes(process.env.BM_ENV ?? "") ||
      request.headers.get("authorization") !== `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN ?? ""}`) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  const email = new URL(request.url).searchParams.get("email");
  if (email === null) return Response.json({ error: "email_required" }, { status: 400 });
  const captured = readCapturedOtp(email);
  return captured === undefined
    ? Response.json({ error: "not_found" }, { status: 404 })
    : Response.json({ otp: captured.otp, type: captured.type });
}
