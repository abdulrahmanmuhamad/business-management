import {
  consumeEnrollmentRateLimit,
  ENROLLMENT_OPERATION_LIMIT,
  resetEnrollmentRateLimitsForTests
} from "../../../../lib/business-rate-limit";
import { enrollmentNetworkKey } from "../../../../lib/auth-environment";

export async function POST(request: Request) {
  if (!["test", "ci"].includes(process.env.BM_ENV ?? "") ||
      request.headers.get("authorization") !== `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN ?? ""}`) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  if (new URL(request.url).searchParams.get("exhaust") === "otp") {
    const networkKey = enrollmentNetworkKey(request);
    for (let attempt = 0; attempt < ENROLLMENT_OPERATION_LIMIT; attempt += 1) {
      consumeEnrollmentRateLimit({ operation: "enrollment.otp", networkKey });
    }
    return Response.json({ exhausted: "enrollment.otp", attempts: ENROLLMENT_OPERATION_LIMIT });
  }
  return Response.json({ reset: true, removed: resetEnrollmentRateLimitsForTests() });
}
