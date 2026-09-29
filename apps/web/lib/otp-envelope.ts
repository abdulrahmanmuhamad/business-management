export interface OtpResponseTiming {
  readonly now: () => number;
  readonly wait: (milliseconds: number) => Promise<void>;
  readonly durationMilliseconds: number;
  readonly cleanupMarginMilliseconds: number;
}

export async function executeOtpPublicEnvelope(input: {
  readonly timing: OtpResponseTiming;
  readonly startedAt?: number;
  readonly eligible: (statementTimeoutMilliseconds: number) => Promise<boolean>;
  readonly deliver: (timeoutMilliseconds: number) => Promise<void>;
}): Promise<Response> {
  const startedAt = input.startedAt ?? input.timing.now();
  const deadline = startedAt + input.timing.durationMilliseconds;
  const workDeadline = deadline - input.timing.cleanupMarginMilliseconds;
  try {
    const eligibilityBudget = Math.floor(workDeadline - input.timing.now());
    const eligible = eligibilityBudget > 0 && await input.eligible(eligibilityBudget);
    const providerBudget = Math.floor(workDeadline - input.timing.now());
    if (eligible && providerBudget > 0) await input.deliver(providerBudget);
  } catch {
    // Eligibility and delivery outcomes are private and share one response.
  }
  await input.timing.wait(Math.max(0, deadline - input.timing.now()));
  return Response.json({ success: true }, {
    status: 200, headers: { "Cache-Control": "private, no-store", Pragma: "no-cache" }
  });
}
