export interface OtpResponseTiming {
  readonly now: () => number;
  readonly wait: (milliseconds: number) => Promise<void>;
  readonly durationMilliseconds: number;
  readonly cleanupMarginMilliseconds: number;
}

export interface OtpRequestDeadline {
  readonly timing: OtpResponseTiming;
  readonly startedAt: number;
  readonly publicDeadline: number;
  readonly workDeadline: number;
}

export const OTP_PUBLIC_COMPLETION_TARGET_MILLISECONDS = 4_500;
export const OTP_OPERATIONAL_CLEANUP_MARGIN_MILLISECONDS = 300;
export const OTP_ABSOLUTE_TEST_CEILING_MILLISECONDS = 5_275;
export const OTP_REQUEST_BODY_MAX_BYTES = 1_024;

export function createOtpRequestDeadline(
  timing: OtpResponseTiming,
  startedAt: number = timing.now()
): OtpRequestDeadline {
  return {
    timing,
    startedAt,
    publicDeadline: startedAt + timing.durationMilliseconds,
    workDeadline: startedAt + timing.durationMilliseconds - timing.cleanupMarginMilliseconds
  };
}

export function remainingOtpWorkMilliseconds(deadline: OtpRequestDeadline): number {
  return Math.max(0, Math.floor(deadline.workDeadline - deadline.timing.now()));
}

export async function readBoundedOtpJson(
  request: Request,
  deadline: OtpRequestDeadline,
  maximumBytes: number = OTP_REQUEST_BODY_MAX_BYTES
): Promise<unknown> {
  if (!Number.isInteger(maximumBytes) || maximumBytes < 1) throw new TypeError("OTP body limit must be positive.");
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && (!/^\d+$/u.test(declaredLength) || Number(declaredLength) > maximumBytes)) {
    throw new Error("OTP request body is invalid.");
  }
  if (request.body === null) throw new Error("OTP request body is required.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let expired = false;
  const remaining = remainingOtpWorkMilliseconds(deadline);
  if (remaining < 1) {
    await reader.cancel("OTP request deadline expired.");
    throw new Error("OTP request deadline expired.");
  }
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel("OTP request deadline expired.").catch(() => undefined);
  }, remaining);
  try {
    while (true) {
      const next = await reader.read();
      if (expired) throw new Error("OTP request deadline expired.");
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maximumBytes) {
        await reader.cancel("OTP request body exceeded its byte limit.");
        throw new Error("OTP request body exceeded its byte limit.");
      }
      chunks.push(next.value);
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown;
}

export async function executeOtpPublicEnvelope(input: {
  readonly deadline: OtpRequestDeadline;
  readonly eligible: (statementTimeoutMilliseconds: number) => Promise<boolean>;
  readonly deliver: (timeoutMilliseconds: number) => Promise<void>;
}): Promise<Response> {
  try {
    const eligibilityBudget = remainingOtpWorkMilliseconds(input.deadline);
    const eligible = eligibilityBudget > 0 && await input.eligible(eligibilityBudget);
    const providerBudget = remainingOtpWorkMilliseconds(input.deadline);
    if (eligible && providerBudget > 0) await input.deliver(providerBudget);
  } catch {
    // Eligibility and delivery outcomes are private and share one response.
  }
  await input.deadline.timing.wait(Math.max(0, input.deadline.publicDeadline - input.deadline.timing.now()));
  return Response.json({ success: true }, {
    status: 200, headers: { "Cache-Control": "private, no-store", Pragma: "no-cache" }
  });
}
