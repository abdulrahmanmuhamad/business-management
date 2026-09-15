import type { DatabasePool } from "./pool.js";
import { withWorkerTransaction } from "./pool.js";
import { StaleJobLeaseError } from "./jobs.js";

export const evidenceVerifyJobEnqueuer = "evidence-verify-job-enqueuer";
export const evidenceVerifyWorker = "evidence-verify-worker";
export const evidenceVerifyEventType = "internal.evidence.verify.v2";
// The canonical-string v2 ingress maps to the existing trusted v1 job. Its
// numeric payload is generated only from validated authoritative DB columns.
export const evidenceVerifyJobType = "internal.evidence.verify.v1";

const canonicalUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface EvidenceVerifyPayload {
  readonly evidence_id: string;
  readonly evidence_object_version: number;
}

export function parseEvidenceVerifyJobPayload(
  payload: unknown,
  evidenceId: string,
  evidenceObjectVersion: number
): EvidenceVerifyPayload {
  if (!isRecord(payload)) throw new TypeError("Evidence verification payload must be an object.");
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > 16_384) {
    throw new TypeError("Evidence verification payload exceeds the 16 KiB maximum.");
  }
  const keys = Object.keys(payload).sort();
  if (keys.length !== 2 || keys[0] !== "evidence_id" || keys[1] !== "evidence_object_version") {
    throw new TypeError("Evidence verification payload must contain only the evidence reference.");
  }
  if (typeof payload.evidence_id !== "string" || !canonicalUuid.test(payload.evidence_id) ||
      typeof payload.evidence_object_version !== "number" ||
      !Number.isSafeInteger(payload.evidence_object_version) || payload.evidence_object_version < 1 ||
      payload.evidence_id !== evidenceId || payload.evidence_object_version !== evidenceObjectVersion) {
    throw new TypeError("Evidence verification payload must match its authoritative job evidence reference.");
  }
  return {
    evidence_id: payload.evidence_id,
    evidence_object_version: payload.evidence_object_version
  };
}

export type EvidenceVerifyEnqueueResult =
  | { readonly status: "idle" }
  | { readonly status: "enqueued"; readonly eventId: string; readonly jobId: string }
  | { readonly status: "quarantined"; readonly eventId: string; readonly error: string };

export interface EvidenceVerificationClaim {
  readonly tenantId: string;
  readonly jobId: string;
  readonly locationId: string;
  readonly sourceOutboxEventId: string;
  readonly operationId: string;
  readonly evidenceId: string;
  readonly evidenceObjectVersion: number;
  readonly evidenceMetadataVersion: number;
  readonly storageProvider: string;
  readonly storageKey: string;
  readonly providerObjectVersion: string | null;
  readonly originalFilename: string;
  readonly storedMediaType: string;
  readonly storedByteSize: number;
  readonly storedChecksumSha256: string;
  readonly declaredMediaType: string;
  readonly declaredByteSize: number;
  readonly declaredChecksumSha256: string;
  readonly payload: EvidenceVerifyPayload;
  readonly attemptNumber: number;
  readonly maxAttempts: number;
  readonly leaseToken: string;
  readonly workerPrincipal: string;
  readonly jobVersion: number;
}

export type EvidenceVerificationClaimResult =
  | { readonly status: "idle" }
  | { readonly status: "quarantined"; readonly jobId: string; readonly error: string }
  | { readonly status: "claimed"; readonly claim: EvidenceVerificationClaim };

interface RawClaim {
  readonly status: "idle" | "quarantined" | "claimed";
  readonly tenant_id?: string;
  readonly job_id?: string;
  readonly location_id?: string;
  readonly source_outbox_event_id?: string;
  readonly operation_id?: string;
  readonly evidence_id?: string;
  readonly evidence_object_version?: number;
  readonly evidence_metadata_version?: number;
  readonly storage_provider?: string;
  readonly storage_key?: string;
  readonly provider_object_version?: string | null;
  readonly original_filename?: string;
  readonly stored_media_type?: string;
  readonly stored_byte_size?: number;
  readonly stored_checksum_sha256?: string;
  readonly declared_media_type?: string;
  readonly declared_byte_size?: number;
  readonly declared_checksum_sha256?: string;
  readonly payload?: unknown;
  readonly attempt_number?: number;
  readonly max_attempts?: number;
  readonly lease_token?: string;
  readonly worker_principal?: string;
  readonly job_version?: number;
  readonly error?: string;
}

export async function processOneEvidenceVerificationJobEnqueue(
  pool: DatabasePool
): Promise<EvidenceVerifyEnqueueResult> {
  return withWorkerTransaction(pool, async (client) => {
    const response = await client.query<{ result: {
      readonly status: "idle" | "enqueued" | "quarantined";
      readonly event_id?: string;
      readonly job_id?: string;
      readonly error?: string;
    } }>("SELECT bm.queue_enqueue_next_evidence_verify() AS result");
    const row = response.rows[0]?.result;
    if (row === undefined || row.status === "idle") return { status: "idle" };
    if (row.event_id === undefined) throw new Error("Evidence verification enqueue omitted its event.");
    if (row.status === "quarantined") {
      if (row.error === undefined) throw new Error("Evidence verification enqueue omitted its failure.");
      return { status: "quarantined", eventId: row.event_id, error: row.error };
    }
    if (row.job_id === undefined) throw new Error("Evidence verification enqueue omitted durable work.");
    return { status: "enqueued", eventId: row.event_id, jobId: row.job_id };
  });
}

export async function claimNextEvidenceVerificationJob(
  pool: DatabasePool,
  leaseDurationSeconds = 30
): Promise<EvidenceVerificationClaimResult> {
  if (!Number.isSafeInteger(leaseDurationSeconds) || leaseDurationSeconds < 1 || leaseDurationSeconds > 3600) {
    throw new TypeError("Lease duration must be an integer from 1 through 3600 seconds.");
  }
  return withWorkerTransaction(pool, async (client) => {
    const response = await client.query<{ result: RawClaim }>(
      "SELECT bm.queue_claim_next_evidence_verify_job($1) AS result",
      [leaseDurationSeconds]
    );
    const row = response.rows[0]?.result;
    if (row === undefined || row.status === "idle") return { status: "idle" };
    if (row.status === "quarantined") {
      if (row.job_id === undefined || row.error === undefined) {
        throw new Error("Evidence verification claim returned an invalid quarantine result.");
      }
      return { status: "quarantined", jobId: row.job_id, error: row.error };
    }
    if (row.tenant_id === undefined || row.job_id === undefined || row.location_id === undefined ||
        row.source_outbox_event_id === undefined || row.operation_id === undefined ||
        row.evidence_id === undefined || row.evidence_object_version === undefined ||
        row.evidence_metadata_version === undefined || row.storage_provider === undefined ||
        row.storage_key === undefined || row.original_filename === undefined ||
        row.stored_media_type === undefined || row.stored_byte_size === undefined ||
        row.stored_checksum_sha256 === undefined || row.declared_media_type === undefined ||
        row.declared_byte_size === undefined || row.declared_checksum_sha256 === undefined ||
        row.attempt_number === undefined || row.max_attempts === undefined ||
        row.lease_token === undefined || row.worker_principal === undefined || row.job_version === undefined) {
      throw new Error("Evidence verification claim returned an invalid lease.");
    }
    const payload = parseEvidenceVerifyJobPayload(
      row.payload,
      row.evidence_id,
      row.evidence_object_version
    );
    return {
      status: "claimed",
      claim: {
        tenantId: row.tenant_id,
        jobId: row.job_id,
        locationId: row.location_id,
        sourceOutboxEventId: row.source_outbox_event_id,
        operationId: row.operation_id,
        evidenceId: row.evidence_id,
        evidenceObjectVersion: row.evidence_object_version,
        evidenceMetadataVersion: row.evidence_metadata_version,
        storageProvider: row.storage_provider,
        storageKey: row.storage_key,
        providerObjectVersion: row.provider_object_version ?? null,
        originalFilename: row.original_filename,
        storedMediaType: row.stored_media_type,
        storedByteSize: row.stored_byte_size,
        storedChecksumSha256: row.stored_checksum_sha256,
        declaredMediaType: row.declared_media_type,
        declaredByteSize: row.declared_byte_size,
        declaredChecksumSha256: row.declared_checksum_sha256,
        payload,
        attemptNumber: row.attempt_number,
        maxAttempts: row.max_attempts,
        leaseToken: row.lease_token,
        workerPrincipal: row.worker_principal,
        jobVersion: row.job_version
      }
    };
  });
}

export type EvidenceVerificationObservation =
  | { readonly objectState: "missing" }
  | {
    readonly objectState: "present";
    readonly checksumSha256: string;
    readonly byteSize: number;
    readonly detectedMediaType: string;
  };

export interface EvidenceVerificationSettlementResult {
  readonly status: "clean" | "quarantined" | "rejected";
  readonly evidence_id: string;
  readonly evidence_version: number;
  readonly operation_id: string;
  readonly outbox_event_id: string;
}

export async function settleEvidenceVerificationSuccess(
  pool: DatabasePool,
  claim: EvidenceVerificationClaim,
  observation: EvidenceVerificationObservation
): Promise<EvidenceVerificationSettlementResult> {
  return withWorkerTransaction(pool, async (client) => {
    const response = await client.query<{ result: EvidenceVerificationSettlementResult | null }>(
      "SELECT bm.queue_settle_evidence_verify_success($1,$2,$3,$4,$5,$6,$7,$8) AS result",
      [claim.jobId, claim.attemptNumber, claim.leaseToken, claim.jobVersion,
        observation.objectState,
        observation.objectState === "present" ? observation.checksumSha256 : null,
        observation.objectState === "present" ? observation.byteSize : null,
        observation.objectState === "present" ? observation.detectedMediaType : null]
    );
    const result = response.rows[0]?.result;
    if (result === undefined || result === null) throw new StaleJobLeaseError();
    return result;
  });
}

export async function settleEvidenceVerificationFailure(
  pool: DatabasePool,
  claim: EvidenceVerificationClaim,
  errorMessage: string
): Promise<"retryable" | "quarantined"> {
  const bounded = errorMessage.replaceAll(/[\u0000-\u001f\u007f]+/gu, " ").trim().slice(0, 1000);
  if (bounded.length === 0) throw new TypeError("Evidence verification failure must contain a bounded message.");
  return withWorkerTransaction(pool, async (client) => {
    const response = await client.query<{ status: "retryable" | "quarantined" | null }>(
      "SELECT bm.queue_settle_evidence_verify_failure($1,$2,$3,$4,$5) AS status",
      [claim.jobId, claim.attemptNumber, claim.leaseToken, claim.jobVersion, bounded]
    );
    const status = response.rows[0]?.status;
    if (status !== "retryable" && status !== "quarantined") throw new StaleJobLeaseError();
    return status;
  });
}
