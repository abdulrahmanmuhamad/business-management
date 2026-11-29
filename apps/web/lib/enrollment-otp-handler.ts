import { strictObjectBody } from "./api-security";
import { enrollmentHeaders } from "./enrollment-http";
import { executeOtpPublicEnvelope, readBoundedOtpJson, type OtpRequestDeadline } from "./otp-envelope";

export interface EnrollmentOtpExecutionInput {
  readonly request: Request;
  readonly email: string;
  readonly invitationSecret?: string;
  readonly deadline: OtpRequestDeadline;
}

export interface EnrollmentOtpExecutionDependencies {
  readonly consumePrincipalRateLimit: (input: EnrollmentOtpExecutionInput) => Promise<{
    readonly allowed: boolean;
    readonly retryAfterSeconds: number;
  }>;
  readonly eligible: (input: EnrollmentOtpExecutionInput) => Promise<boolean>;
  readonly deliver: (input: EnrollmentOtpExecutionInput) => Promise<void>;
}

export function createEnrollmentOtpExecutionHandler(dependencies: EnrollmentOtpExecutionDependencies) {
  return async (input: EnrollmentOtpExecutionInput): Promise<Response> => {
    try {
      const rateLimit = await dependencies.consumePrincipalRateLimit(input);
      if (!rateLimit.allowed) {
        // The documented RateLimited reply (plan W12: the recorded browser traffic showed this one answered
        // { message } without the private cache headers). The enrollment page reads only the status.
        return Response.json({ error: "rate_limited" }, {
          status: 429,
          headers: {
            ...enrollmentHeaders,
            "Retry-After": String(rateLimit.retryAfterSeconds),
            "X-Retry-After": String(rateLimit.retryAfterSeconds)
          }
        });
      }
      return executeOtpPublicEnvelope({
        deadline: input.deadline,
        eligible: async () => dependencies.eligible(input),
        deliver: async () => dependencies.deliver(input)
      });
    } catch {
      if (input.invitationSecret !== undefined) {
        return executeOtpPublicEnvelope({
          deadline: input.deadline,
          eligible: async () => false,
          deliver: async () => undefined
        });
      }
      return Response.json({ message: "Authentication is temporarily unavailable." }, { status: 503 });
    }
  };
}

export interface EnrollmentOtpRouteDependencies {
  readonly createDeadline: () => OtpRequestDeadline;
  readonly rateLimit: (request: Request) => Response | null;
  readonly sameOrigin: (request: Request) => boolean;
  readonly execute: (input: EnrollmentOtpExecutionInput) => Promise<Response>;
  readonly genericHeaders: Readonly<Record<string, string>>;
}

export function createEnrollmentOtpRouteHandler(dependencies: EnrollmentOtpRouteDependencies) {
  return async (request: Request): Promise<Response> => {
    const deadline = dependencies.createDeadline();
    const limited = dependencies.rateLimit(request);
    if (limited !== null) return limited;
    if (!dependencies.sameOrigin(request)) {
      return Response.json({ success: true }, { headers: dependencies.genericHeaders });
    }
    const body = strictObjectBody(await readBoundedOtpJson(request, deadline).catch(() => null), ["token", "email"]);
    if (typeof body?.token !== "string" || typeof body?.email !== "string") {
      return Response.json({ success: true }, { headers: dependencies.genericHeaders });
    }
    try {
      const target = new URL("/api/auth/email-otp/send-verification-otp", request.url);
      const response = await dependencies.execute({
        request: new Request(target, {
          method: "POST",
          headers: request.headers,
          body: JSON.stringify({ email: body.email, type: "sign-in" })
        }),
        email: body.email,
        invitationSecret: body.token,
        deadline
      });
      const responseHeaders = new Headers(response.headers);
      responseHeaders.set("Cache-Control", "private, no-store");
      responseHeaders.set("Pragma", "no-cache");
      return new Response(response.body, { status: response.status, headers: responseHeaders });
    } catch {
      return Response.json({ success: true }, { headers: dependencies.genericHeaders });
    }
  };
}
