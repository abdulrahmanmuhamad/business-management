import { businessAuthHandler, createDefaultOtpRequestDeadline } from "../../../../../lib/auth";
import { requireSameOrigin } from "../../../../../lib/api-security";
import { enrollmentHeaders as headers, enrollmentRateLimit } from "../../../../../lib/enrollment-http";
import { createEnrollmentOtpRouteHandler } from "../../../../../lib/enrollment-otp-handler";

export const POST = createEnrollmentOtpRouteHandler({
  createDeadline: createDefaultOtpRequestDeadline,
  rateLimit: (request) => enrollmentRateLimit(request, "enrollment.otp"),
  sameOrigin: requireSameOrigin,
  execute: ({ request, invitationSecret, deadline }) => businessAuthHandler(request, invitationSecret, deadline),
  genericHeaders: headers
});
