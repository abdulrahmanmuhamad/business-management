export interface OtpResponseTiming {
  readonly now: () => number;
  readonly wait: (milliseconds: number) => Promise<void>;
  readonly durationMilliseconds: number;
}

export async function executeOtpPublicEnvelope(input: {
  readonly timing: OtpResponseTiming;
  readonly eligible: () => Promise<boolean>;
  readonly deliver: () => Promise<void>;
}): Promise<Response> {
  const deadline = input.timing.now() + input.timing.durationMilliseconds;
  try {
    if (await input.eligible()) await input.deliver();
  } catch {
    // Eligibility and delivery outcomes are private and share one response.
  }
  await input.timing.wait(Math.max(0, deadline - input.timing.now()));
  return Response.json({ success: true }, {
    status: 200, headers: { "Cache-Control": "private, no-store", Pragma: "no-cache" }
  });
}
