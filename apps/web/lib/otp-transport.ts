import { AsyncLocalStorage } from "node:async_hooks";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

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

export function captureAllowed(): boolean {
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
  readonly timeoutMs?: number;
}): Promise<void> {
  await sendResendEmail({
    to: input.email,
    subject: otpSubject(input.type),
    text: `Use this code to continue signing in to Business Management: ${input.otp}\n\nThis code expires in 5 minutes.`,
    from: input.from,
    apiKey: input.apiKey,
    ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs })
  });
}

/** One plain-text message through Resend: the same bounded request the sign-in codes use. */
export async function sendResendEmail(input: {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly from: string;
  readonly apiKey: string;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
}): Promise<void> {
  const endpoint = new URL(input.endpoint ?? defaultResendEndpoint);
  if (!['http:', 'https:'].includes(endpoint.protocol)) {
    throw new Error("Authentication email could not be sent. Please try again shortly.");
  }
  const timeout = Math.max(1, Math.floor(input.timeoutMs ?? resendTimeoutMs));
  const payload = JSON.stringify({
    from: input.from,
    to: [input.to],
    subject: input.subject,
    text: input.text
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let outcome: Error | null | undefined;
      let responseBytes = 0;
      const responseChunks: Buffer[] = [];
      const transport = endpoint.protocol === "https:" ? httpsRequest : httpRequest;
      const request = transport(endpoint, {
        method: "POST",
        agent: false,
        headers: {
          authorization: `Bearer ${input.apiKey}`,
          "connection": "close",
          "content-length": String(Buffer.byteLength(payload)),
          "content-type": "application/json"
        }
      }, (response) => {
        response.on("data", (chunk: Buffer) => {
          responseBytes += chunk.byteLength;
          if (responseBytes > 4_096) {
            outcome = new Error("Authentication email provider response was too large.");
            response.destroy(outcome);
            request.destroy(outcome);
            return;
          }
          responseChunks.push(chunk);
        });
        response.once("aborted", () => {
          outcome ??= new Error("Authentication email provider closed the response early.");
          request.destroy(outcome);
        });
        response.once("error", (error) => {
          outcome ??= error;
          request.destroy(error);
        });
        response.once("end", () => {
          try {
            if (response.statusCode === undefined || response.statusCode < 200 || response.statusCode >= 300) {
              throw new Error("Authentication email provider rejected the request.");
            }
            const receipt = JSON.parse(Buffer.concat(responseChunks).toString("utf8")) as unknown;
            if (receipt === null || typeof receipt !== "object" || !("id" in receipt) ||
                typeof receipt.id !== "string" || receipt.id.length < 1 || receipt.id.length > 200) {
              throw new Error("Authentication email provider returned an invalid receipt.");
            }
            outcome = null;
          } catch (error) {
            outcome = error instanceof Error ? error : new Error("Invalid authentication email provider response.");
          }
          request.destroy(outcome ?? undefined);
        });
      });
      const timer = setTimeout(() => {
        outcome = new Error("Authentication email provider deadline expired.");
        request.destroy(outcome);
      }, timeout);
      request.once("error", (error) => { outcome ??= error; });
      request.once("close", () => {
        clearTimeout(timer);
        if (outcome === null) resolve();
        else reject(outcome ?? new Error("Authentication email provider connection closed."));
      });
      request.end(payload);
    });
  } catch {
    throw new Error("Authentication email could not be sent. Please try again shortly.");
  }
}
