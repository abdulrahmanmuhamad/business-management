import { createHmac } from "node:crypto";
import type { QueryResultRow } from "pg";
import { withDatabaseDeadlineClient, type DatabasePool, type DeadlineQuery } from "./pool.js";

export type OtpPrincipalOperation = "send" | "verify";

export interface OtpPrincipalRateLimitResult {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export function normalizeIdentityEmail(email: string): string {
  // Better Auth's identity lookup uses the lower-cased address without an
  // additional trim or provider-specific rewrite. Keep rate-limit identity
  // exactly aligned so alternate casing cannot create another quota.
  return email.toLowerCase();
}

export async function consumeOtpPrincipalRateLimit(
  pool: DatabasePool,
  input: {
    readonly email: string;
    readonly secret: string;
    readonly operation: OtpPrincipalOperation;
    readonly windowSeconds: number;
    readonly max: number;
    readonly nowMilliseconds?: number;
    readonly absoluteDeadlineMilliseconds?: number;
    readonly deadlineNow?: () => number;
  }
): Promise<OtpPrincipalRateLimitResult> {
  if (!Number.isInteger(input.windowSeconds) || input.windowSeconds < 1 ||
      !Number.isInteger(input.max) || input.max < 1) {
    throw new TypeError("OTP principal rate-limit rules must use positive integers.");
  }
  const normalizedEmail = normalizeIdentityEmail(input.email);
  const execute = async (query: DeadlineQuery): Promise<OtpPrincipalRateLimitResult> => {
    const identity = await query<{ id: string }>("SELECT id FROM bm_auth.users WHERE email = $1", [normalizedEmail]);
    const fallback = createHmac("sha256", input.secret)
      .update("bm:otp-principal:v1\0")
      .update(normalizedEmail)
      .digest("hex");
    const principal = identity.rows[0]?.id === undefined
      ? `email-digest:${fallback}`
      : `user:${identity.rows[0].id}`;
    const key = `otp-principal:${input.operation}:${principal}`;
    const now = input.nowMilliseconds ?? Date.now();
    const windowMilliseconds = input.windowSeconds * 1_000;

    // PostgreSQL resolves ON CONFLICT against the newest locked row, making the
    // quota atomic across concurrent requests, pools, processes, and restarts.
    const consumed = await query<{ count: number; last_request: string }>(
      `INSERT INTO bm_auth.rate_limits (key, count, last_request)
       VALUES ($1, 1, $2)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE
           WHEN EXCLUDED.last_request - bm_auth.rate_limits.last_request >= $3 THEN 1
           ELSE bm_auth.rate_limits.count + 1
         END,
         last_request = CASE
           WHEN EXCLUDED.last_request - bm_auth.rate_limits.last_request >= $3
             THEN EXCLUDED.last_request
           ELSE bm_auth.rate_limits.last_request
         END
       WHERE EXCLUDED.last_request - bm_auth.rate_limits.last_request >= $3
          OR bm_auth.rate_limits.count < $4
       RETURNING count, last_request`,
      [key, now, windowMilliseconds, input.max]
    );
    const accepted = consumed.rows[0];
    if (accepted !== undefined) return { allowed: true, retryAfterSeconds: 0 };

    const existing = await query<{ last_request: string }>(
      "SELECT last_request FROM bm_auth.rate_limits WHERE key = $1",
      [key]
    );
    const windowStart = Number(existing.rows[0]?.last_request ?? now);
    const remaining = Math.max(1, Math.ceil((windowStart + windowMilliseconds - now) / 1_000));
    return { allowed: false, retryAfterSeconds: remaining };
  };
  if (input.absoluteDeadlineMilliseconds === undefined) {
    return execute(async <Row extends QueryResultRow>(text: string, values?: readonly unknown[]) =>
      pool.query<Row>(text, values === undefined ? undefined : [...values]));
  }
  return withDatabaseDeadlineClient(pool, {
    absoluteMilliseconds: input.absoluteDeadlineMilliseconds,
    ...(input.deadlineNow === undefined ? {} : { now: input.deadlineNow })
  }, execute);
}
