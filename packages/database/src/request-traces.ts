import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/** FX-02 / OP-04: technical attempt traces and problem reports (migration 234). No business data passes through here. */
export interface RequestTraceInput {
  readonly requestId: string;
  readonly method: string;
  readonly route: string;
  readonly status: number;
  readonly durationMs: number;
  readonly outcome: "completed" | "aborted";
  readonly release: string | null;
  readonly idempotencyKeySha256: string | null;
}

export async function recordRequestTrace(pool: DatabasePool, input: RequestTraceInput): Promise<void> {
  await withApplicationTransaction(pool, (client) => client.query(
    "SELECT bm.request_trace_record($1,$2,$3,$4,$5,$6,$7,$8)",
    [input.requestId, input.method, input.route, input.status, input.durationMs, input.outcome, input.release, input.idempotencyKeySha256]));
}

export interface RequestTraceRow {
  readonly request_id: string; readonly recorded_at: string; readonly method: string; readonly route: string; readonly status: number;
  readonly duration_ms: number; readonly outcome: string; readonly release: string | null; readonly idempotency_key_sha256: string | null;
}

export async function lookupRequestTraces(pool: DatabasePool, input: { readonly sessionId: string; readonly requestId: string | null; readonly idempotencyKeySha256: string | null }): Promise<{ readonly items: readonly RequestTraceRow[] }> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: { items: RequestTraceRow[] } }>("SELECT bm.request_trace_lookup($1,$2,$3) AS result",
      [input.sessionId, input.requestId, input.idempotencyKeySha256]);
    return result.rows[0]?.result ?? { items: [] };
  });
}

export interface ProblemReportInput {
  readonly sessionId: string;
  readonly locationId: string | null;
  readonly requestIds: readonly string[];
  readonly idempotencyKeySha256: string | null;
  readonly route: string | null;
  readonly observedStatus: number | null;
  readonly appVersion: string | null;
  readonly description: string;
}

export async function createProblemReport(pool: DatabasePool, input: ProblemReportInput): Promise<{ readonly id: string }> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: { id: string } }>("SELECT bm.problem_report_create($1,$2,$3::uuid[],$4,$5,$6,$7,$8) AS result",
      [input.sessionId, input.locationId, [...input.requestIds], input.idempotencyKeySha256, input.route, input.observedStatus, input.appVersion, input.description]);
    const created = result.rows[0]?.result;
    if (created === undefined) throw new Error("Problem report was not recorded.");
    return created;
  });
}

export interface ProblemReportRow {
  readonly id: string; readonly created_at: string; readonly tenant_id: string | null; readonly location_id: string | null;
  readonly request_ids: readonly string[]; readonly idempotency_key_sha256: string | null; readonly route: string | null;
  readonly observed_status: number | null; readonly app_version: string | null; readonly description: string;
}

export async function recentProblemReports(pool: DatabasePool, input: { readonly sessionId: string; readonly limit: number }): Promise<{ readonly items: readonly ProblemReportRow[] }> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: { items: ProblemReportRow[] } }>("SELECT bm.problem_reports_recent($1,$2) AS result", [input.sessionId, input.limit]);
    return result.rows[0]?.result ?? { items: [] };
  });
}

/** OP-04 (migration 239): technical job/outbox state for the platform operator. */
export interface PlatformHealth {
  readonly database: "available"; readonly evaluated_at: string;
  readonly jobs: { readonly unresolved: Readonly<Record<string, number>>; readonly waiting: number; readonly oldest_waiting_seconds: number; readonly running: number; readonly stale_leases: number };
  readonly outbox: { readonly waiting: number; readonly oldest_waiting_seconds: number };
}
export async function readPlatformHealth(pool: DatabasePool, sessionId: string): Promise<PlatformHealth> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: PlatformHealth }>("SELECT bm.platform_health($1) AS result", [sessionId]);
    const value = result.rows[0]?.result;
    if (value === undefined) throw new Error("Platform health unavailable.");
    return value;
  });
}
