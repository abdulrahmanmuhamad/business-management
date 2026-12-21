import { withWorkerTransaction, type DatabasePool } from "./pool.js";

/**
 * Security review L3 (migration 277): removes expired sign-in rows a bounded batch at a time. Sessions expired for
 * more than 7 days, verification rows expired for more than a day and rate-limit counters idle for more than a day. `more` says another batch is waiting.
 */
export interface AuthHousekeepingResult {
  readonly status: "idle" | "processed";
  readonly sessions: number;
  readonly verifications: number;
  readonly rate_limits: number;
  readonly more: boolean;
}

export async function runAuthHousekeeping(pool: DatabasePool, batchLimit = 500): Promise<AuthHousekeepingResult> {
  if (!Number.isInteger(batchLimit) || batchLimit < 1 || batchLimit > 5000) throw new TypeError("Housekeeping batch must be 1-5000.");
  return withWorkerTransaction(pool, async (client) => {
    const value = (await client.query<{ result: AuthHousekeepingResult }>("SELECT bm.auth_housekeeping($1) AS result", [batchLimit])).rows[0]?.result;
    if (value === undefined) throw new Error("Auth housekeeping unavailable.");
    return value;
  });
}
