import { databaseErrorCode, databaseErrorConstraint, isPasskeyStepUp, PASSKEY_STEP_UP_MESSAGE } from "@bm/database";
import { consumeEnrollmentRateLimit, type EnrollmentOperation } from "./business-rate-limit";
import { enrollmentNetworkKey } from "./auth-environment";

export const enrollmentHeaders = { "Cache-Control": "private, no-store", Pragma: "no-cache" } as const;

export function enrollmentRateLimit(request: Request, operation: EnrollmentOperation, current?: {
  readonly session: { readonly session: { readonly id: string } };
  readonly policy: { readonly userId: string; readonly tenantId?: string };
}): Response | null {
  const result = consumeEnrollmentRateLimit(current === undefined ? {
    operation, networkKey: enrollmentNetworkKey(request)
  } : {
    operation, actorUserId: current.policy.userId,
    ...(current.policy.tenantId === undefined ? {} : { tenantId: current.policy.tenantId }),
    sessionId: current.session.session.id
  });
  return result.allowed ? null : Response.json({ error: "rate_limited" }, {
    status: 429, headers: { ...enrollmentHeaders, "Retry-After": String(result.retryAfterSeconds) }
  });
}

export function enrollmentMutationError(error: unknown): Response {
  if (isPasskeyStepUp(error)) return Response.json({ error: "passkey_required", code: "PASSKEY_REQUIRED", message: PASSKEY_STEP_UP_MESSAGE }, { status: 403, headers: enrollmentHeaders });
  const code = databaseErrorCode(error);
  const constraint = databaseErrorConstraint(error);
  if (code === "BM422") return Response.json({ error: "invalid_request" }, { status: 400, headers: enrollmentHeaders });
  if (code === "BM409") return Response.json({
    error: constraint === "user_enrollment_idempotency_conflict" ? "idempotency_conflict"
      : constraint === "user_enrollment_open_invitation" ? "open_invitation_exists" : "state_conflict",
    ...(constraint === "user_enrollment_open_invitation"
      ? { message: "This email already has an open invitation. Revoke it first if you want to send a new link." } : {})
  }, { status: 409, headers: enrollmentHeaders });
  return Response.json({ error: "forbidden" }, { status: 403, headers: enrollmentHeaders });
}
