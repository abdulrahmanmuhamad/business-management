type OtpType = "sign-in" | "email-verification" | "forget-password" | "change-email";

interface CapturedOtp {
  readonly otp: string;
  readonly type: OtpType;
  readonly capturedAt: number;
}

const captured = new Map<string, CapturedOtp>();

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
  throw new Error("Production email delivery is not configured. Provider selection is deferred.");
}

export function readCapturedOtp(email: string): CapturedOtp | undefined {
  if (!captureAllowed() || (process.env.AUTH_MAIL_MODE ?? "") !== "capture") return undefined;
  return captured.get(email.toLowerCase());
}

export function clearCapturedOtps(): void {
  captured.clear();
}
