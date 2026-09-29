type OtpType = "sign-in" | "email-verification" | "forget-password" | "change-email";

interface CapturedOtp {
  readonly otp: string;
  readonly type: OtpType;
  readonly capturedAt: number;
}

const captured = new Map<string, CapturedOtp>();
const defaultResendEndpoint = "https://api.resend.com/emails";
const resendTimeoutMs = 5000;
const deliveryDeadline = new AsyncLocalStorage<{ readonly deadline: number; readonly now: () => number }>();

export function withAuthenticationOtpDeliveryTimeout<T>(
  timeoutMilliseconds: number,
  callback: () => Promise<T>,
  now: () => number = () => performance.now()
): Promise<T> {
  return deliveryDeadline.run({ deadline: now() + Math.max(1, Math.floor(timeoutMilliseconds)), now }, callback);
}

function captureAllowed(): boolean {
  return ["development", "test", "ci"].includes(process.env.BM_ENV ?? "");
}

export async function sendAuthenticationOtp(input: {
  readonly email: string;
  readonly otp: string;
  readonly type: OtpType;
}): Promise<void> {
  if ((process.env.AUTH_MAIL_MODE ?? "") === "capture" && captureAllowed()) {
    captured.set(input.email.toLowerCase(), { otp: input.otp, type: input.type, capturedAt: Date.now() });
    return;
  }
  if ((process.env.AUTH_MAIL_MODE ?? "") !== "external") {
    throw new Error("Authentication email delivery is not configured.");
  }
  const budget = deliveryDeadline.getStore();
  const remainingTimeout = budget === undefined
    ? resendTimeoutMs : Math.max(1, Math.floor(budget.deadline - budget.now()));
  await sendResendAuthenticationOtp({
    ...input,
    from: process.env.AUTH_MAIL_FROM ?? "",
    apiKey: process.env.RESEND_API_KEY ?? "",
    endpoint: defaultResendEndpoint,
    timeoutMs: Math.min(resendTimeoutMs, remainingTimeout)
  });
}

export function readCapturedOtp(email: string): CapturedOtp | undefined {
  if (!captureAllowed() || (process.env.AUTH_MAIL_MODE ?? "") !== "capture") return undefined;
  return captured.get(email.toLowerCase());
}

export function clearCapturedOtps(): void {
  captured.clear();
}

function otpSubject(type: OtpType): string {
  switch (type) {
    case "email-verification": return "Verify your Business Management email";
    case "forget-password": return "Reset your Business Management sign-in";
    case "change-email": return "Confirm your Business Management email change";
    case "sign-in": return "Your Business Management sign-in code";
  }
}

export async function sendResendAuthenticationOtp(input: {
  readonly email: string;
  readonly otp: string;
  readonly type: OtpType;
  readonly from: string;
  readonly apiKey: string;
  readonly endpoint?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}): Promise<void> {
  const endpoint = input.endpoint ?? defaultResendEndpoint;
  const fetcher = input.fetchImpl ?? fetch;
  const timeout = input.timeoutMs ?? resendTimeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetcher(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${input.apiKey}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        from: input.from,
        to: [input.email],
        subject: otpSubject(input.type),
        text: `Use this code to continue signing in to Business Management: ${input.otp}\n\nThis code expires in 5 minutes.`
      })
    });
    if (!response.ok) {
      throw new Error("Authentication email provider rejected the request.");
    }
    const receipt: unknown = await response.json();
    if (receipt === null || typeof receipt !== "object" || !("id" in receipt) ||
        typeof receipt.id !== "string" || receipt.id.length < 1 || receipt.id.length > 200) {
      throw new Error("Authentication email provider returned an invalid receipt.");
    }
  } catch {
    throw new Error("Authentication email could not be sent. Please try again shortly.");
  } finally {
    clearTimeout(timer);
  }
}
import { AsyncLocalStorage } from "node:async_hooks";
