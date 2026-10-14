import { withWorkerTransaction, type DatabasePool } from "./pool.js";
import type { PncSession } from "./pnc.js";
import { withApplicationTransaction } from "./pool.js";

export interface PncJobClaim {
  readonly status: "idle" | "claimed" | "quarantined";
  readonly job_id?: string;
  readonly attempt_number?: number;
  readonly lease_token?: string;
  readonly job_version?: number;
}
export type PncFoundationOutcome = "synthetic_attention" | "adapter_unavailable" | "transient_failure";
export interface PncJobResult {
  readonly status: "idle" | "stale" | "succeeded" | "retryable" | "quarantined";
  readonly result?: { readonly resource_type: "candidate"; readonly resource_id: string } | null;
  readonly synthetic?: boolean;
  readonly error_code?: string | null;
}
export interface PncOperationStatus {
  readonly operation_id: string;
  readonly state: "queued" | "running" | "needs_attention" | "failed" | "succeeded";
  readonly result: { readonly resource_type: "candidate"; readonly resource_id: string } | null;
  readonly error_code: string | null;
  readonly updated_at: string;
}
export function claimPncFoundationJob(pool: DatabasePool, leaseSeconds = 30): Promise<PncJobClaim> {
  if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) {
    throw new TypeError("Invalid PNC lease duration.");
  }
  return withWorkerTransaction(pool, async client => {
    const response = await client.query<{ result: PncJobClaim }>("SELECT bm.pnc_claim_next_job($1) AS result", [leaseSeconds]);
    const result = response.rows[0]?.result;
    if (result === undefined) throw new Error("PNC claim unavailable.");
    return result;
  });
}
export function settlePncFoundationJob(pool: DatabasePool, claim: PncJobClaim, outcome: PncFoundationOutcome): Promise<PncJobResult> {
  if (claim.status !== "claimed" || claim.job_id === undefined || claim.attempt_number === undefined ||
    claim.lease_token === undefined || claim.job_version === undefined) throw new TypeError("Invalid PNC claim.");
  return withWorkerTransaction(pool, async client => {
    const response = await client.query<{ result: PncJobResult }>("SELECT bm.pnc_settle_job($1,$2,$3,$4,$5) AS result",
      [claim.job_id, claim.attempt_number, claim.lease_token, claim.job_version, outcome]);
    const result = response.rows[0]?.result;
    if (result === undefined) throw new Error("PNC settlement unavailable.");
    return result;
  });
}
// No extraction adapter is registered. Never acknowledge absent processing as success.
export async function processOnePncFoundationJob(pool: DatabasePool): Promise<PncJobResult> {
  const claim = await claimPncFoundationJob(pool);
  if (claim.status !== "claimed") return { status: claim.status };
  return settlePncFoundationJob(pool, claim, "adapter_unavailable");
}
export function getPncOperationStatus(pool: DatabasePool, input: PncSession & {
  readonly operationId?: string; readonly candidateId?: string;
}): Promise<PncOperationStatus> {
  if ((input.operationId === undefined) === (input.candidateId === undefined)) throw new TypeError("One PNC operation reference required.");
  return withApplicationTransaction(pool, async client => {
    const command = input.operationId === undefined ? "pnc_candidate_operation" : "pnc_operation_status";
    const response = await client.query<{ result: PncOperationStatus }>(`SELECT bm.${command}($1,$2,$3,$4) AS result`,
      [input.sessionId, input.supportGrantId ?? null, input.locationId, input.operationId ?? input.candidateId]);
    const result = response.rows[0]?.result;
    if (result === undefined) throw new Error("PNC operation unavailable.");
    return result;
  });
}
