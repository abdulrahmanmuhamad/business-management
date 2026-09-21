import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { demoBoundaryActive } from "./demo-boundary";

type OtpType = "sign-in" | "email-verification" | "forget-password" | "change-email";

interface CapturedOtp {
  readonly otp: string;
  readonly type: OtpType;
  readonly capturedAt: number;
  readonly expiresAt: number;
  readonly usedAt?: number;
}

const captured = new Map<string, CapturedOtp>();

function captureFile(): string | undefined {
  const evidenceRoot = process.env.PRIVATE_OBJECT_STORAGE_ROOT;
  if (!demoBoundaryActive() || evidenceRoot === undefined || !isAbsolute(evidenceRoot)) return undefined;
  return resolve(evidenceRoot, "..", "otp-capture.json");
}

function readStore(): Map<string, CapturedOtp> {
  const path = captureFile();
  if (path === undefined || !existsSync(path)) return captured;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, CapturedOtp>;
    return new Map(Object.entries(value));
  } catch { return new Map(); }
}

function writeStore(value: Map<string, CapturedOtp>): void {
  const path = captureFile();
  if (path === undefined) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(Object.fromEntries(value), null, 2), { encoding: "utf8", mode: 0o600 });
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
    const capturedAt = Date.now();
    const store = readStore();
    store.set(input.email.toLowerCase(), { otp: input.otp, type: input.type, capturedAt, expiresAt: capturedAt + 300_000 });
    writeStore(store);
    return;
  }
  throw new Error("Production email delivery is not configured. Provider selection is deferred.");
}

export function readCapturedOtp(email: string): CapturedOtp | undefined {
  if (!captureAllowed() || (process.env.AUTH_MAIL_MODE ?? "") !== "capture") return undefined;
  return readStore().get(email.toLowerCase());
}

export function listCapturedOtps(): readonly (CapturedOtp & { readonly email: string; readonly state: "Ready" | "Expired" | "Used" })[] {
  if (!captureAllowed() || (process.env.AUTH_MAIL_MODE ?? "") !== "capture") return [];
  const now = Date.now();
  return [...readStore().entries()].map(([email, value]) => ({ email, ...value,
    state: value.usedAt !== undefined ? "Used" as const : now >= value.expiresAt ? "Expired" as const : "Ready" as const }))
    .sort((left, right) => right.capturedAt - left.capturedAt || left.email.localeCompare(right.email));
}

export function markCapturedOtpUsed(email: string): void {
  const key = email.toLowerCase();
  const store = readStore();
  const value = store.get(key);
  if (value !== undefined) {
    store.set(key, { ...value, usedAt: Date.now() });
    writeStore(store);
  }
}

export function clearCapturedOtps(): void {
  captured.clear();
  const path = captureFile();
  if (path !== undefined) rmSync(path, { force: true });
}
