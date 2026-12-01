import type { DatabasePool, TenantClient } from "./pool.js";
import { withWorkerTransaction } from "./pool.js";

export const evidenceJobEnqueuer = "evidence-job-enqueuer";
export const evidenceNoopWorker = "evidence-noop-worker";
export const evidenceReceivedEventType = "internal.evidence.received.v1";
export const evidenceNoopJobType = "internal.evidence.noop.v1";

const canonicalUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export interface DurableJobClaim {
  readonly tenantId: string;
  readonly jobId: string;
  readonly locationId: string | null;
  readonly sourceOutboxEventId: string;
  readonly consumer: string;
  readonly jobType: string;
  readonly handlerVersion: number;
  readonly payload: unknown;
  readonly evidenceId: string | null;
  readonly evidenceObjectVersion: number | null;
  readonly attemptNumber: number;
  readonly maxAttempts: number;
  readonly leaseToken: string;
  readonly workerService: string;
  readonly jobVersion: number;
}

export type JobClaimResult =
  | { readonly status: "idle" }
  | { readonly status: "quarantined"; readonly jobId: string; readonly error: string }
  | { readonly status: "claimed"; readonly claim: DurableJobClaim };

export type EvidenceEnqueueResult =
  | { readonly status: "idle" }
  | { readonly status: "enqueued"; readonly eventId: string; readonly jobId: string }
  | { readonly status: "quarantined"; readonly eventId: string; readonly error: string };

export type DurableJobRunResult =
  | { readonly status: "idle" }
  | { readonly status: "succeeded" | "retryable" | "quarantined"; readonly jobId: string; readonly error?: string };

export class StaleJobLeaseError extends Error {
  public constructor() {
    super("Durable job lease is no longer active.");
    this.name = "StaleJobLeaseError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface EvidenceNoopPayload {
  readonly evidence_id: string;
  readonly evidence_object_version: number;
}

export function parseEvidenceNoopJobPayload(
  payload: unknown,
  evidenceId: string | null,
  evidenceObjectVersion: number | null
): EvidenceNoopPayload {
  if (!isRecord(payload)) throw new TypeError("Evidence no-op payload must be an object.");
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") > 16_384) {
    throw new TypeError("Evidence no-op payload exceeds the 16 KiB maximum.");
  }
  const keys = Object.keys(payload).sort();
  if (keys.length !== 2 || keys[0] !== "evidence_id" || keys[1] !== "evidence_object_version") {
    throw new TypeError("Evidence no-op payload must contain only the evidence reference.");
  }
  const payloadEvidenceId = payload.evidence_id;
  const payloadObjectVersion = payload.evidence_object_version;
  if (typeof payloadEvidenceId !== "string" || !canonicalUuid.test(payloadEvidenceId) ||
      typeof payloadObjectVersion !== "number" || !Number.isSafeInteger(payloadObjectVersion) ||
      payloadObjectVersion < 1 || payloadEvidenceId !== evidenceId ||
      payloadObjectVersion !== evidenceObjectVersion) {
    throw new TypeError("Evidence no-op payload must match its authoritative job evidence reference.");
  }
  return { evidence_id: payloadEvidenceId, evidence_object_version: payloadObjectVersion };
}

function boundedError(error: unknown): string {
  const message = error instanceof Error ? error.message : "Synthetic evidence job failed.";
  return message.replaceAll(/[\u0000-\u001f\u007f]+/gu, " ").trim().slice(0, 1000) || "Synthetic evidence job failed.";
}

export async function processOneEvidenceJobEnqueue(
  pool: DatabasePool
): Promise<EvidenceEnqueueResult> {
  return withWorkerTransaction(pool, async (client) => {
    const command = await client.query<{ result: {
      readonly status: "idle" | "enqueued" | "quarantined";
      readonly event_id?: string;
      readonly job_id?: string;
      readonly error?: string;
    } }>("SELECT bm.queue_enqueue_next_evidence_noop() AS result");
    const result = command.rows[0]?.result;
    if (result === undefined || result.status === "idle") return { status: "idle" };
    if (result.event_id === undefined) throw new Error("Evidence enqueue command omitted its event.");
    if (result.status === "quarantined") {
      if (result.error === undefined) throw new Error("Evidence enqueue command omitted its failure.");
      return { status: "quarantined", eventId: result.event_id, error: result.error };
    }
    if (result.job_id === undefined) throw new Error("Evidence enqueue command omitted durable work.");
    return { status: "enqueued", eventId: result.event_id, jobId: result.job_id };
  });
}

export async function claimNextDurableJob(
  pool: DatabasePool,
  leaseDurationSeconds = 30
): Promise<JobClaimResult> {
  if (!Number.isSafeInteger(leaseDurationSeconds) || leaseDurationSeconds < 1 || leaseDurationSeconds > 3600) {
    throw new TypeError("Lease duration must be an integer from 1 through 3600 seconds.");
  }
  return withWorkerTransaction(pool, async (client) => {
    const command = await client.query<{ result: {
      readonly status: "idle" | "quarantined" | "claimed";
      readonly job_id?: string;
      readonly error?: string;
      readonly location_id?: string | null;
      readonly source_outbox_event_id?: string;
      readonly consumer?: string;
      readonly job_type?: string;
      readonly handler_version?: number;
      readonly payload?: unknown;
      readonly evidence_id?: string | null;
      readonly evidence_object_version?: number | null;
      readonly attempt_number?: number;
      readonly max_attempts?: number;
      readonly lease_token?: string;
      readonly worker_principal?: string;
      readonly job_version?: number;
      readonly tenant_id?: string;
    } }>(
      "SELECT bm.queue_claim_next_evidence_noop_job($1) AS result",
      [leaseDurationSeconds]
    );
    const row = command.rows[0]?.result;
    if (row === undefined || row.status === "idle") return { status: "idle" };
    if (row.status === "quarantined") {
      if (row.job_id === undefined || row.error === undefined) {
        throw new Error("Queue claim command returned an invalid quarantine result.");
      }
      return { status: "quarantined", jobId: row.job_id, error: row.error };
    }
    if (row.job_id === undefined || row.source_outbox_event_id === undefined ||
        row.consumer === undefined || row.job_type === undefined || row.handler_version === undefined ||
        row.attempt_number === undefined || row.max_attempts === undefined || row.lease_token === undefined ||
        row.worker_principal === undefined || row.job_version === undefined || row.tenant_id === undefined) {
      throw new Error("Queue claim command returned an invalid lease.");
    }
    return {
      status: "claimed",
      claim: {
        tenantId: row.tenant_id, jobId: row.job_id, locationId: row.location_id ?? null,
        sourceOutboxEventId: row.source_outbox_event_id, consumer: row.consumer,
        jobType: row.job_type, handlerVersion: row.handler_version, payload: row.payload,
        evidenceId: row.evidence_id ?? null, evidenceObjectVersion: row.evidence_object_version ?? null,
        attemptNumber: row.attempt_number, maxAttempts: row.max_attempts,
        leaseToken: row.lease_token, workerService: row.worker_principal, jobVersion: row.job_version
      }
    };
  });
}

type DurableJobHandler = (client: TenantClient, claim: DurableJobClaim) => Promise<void>;

const applySyntheticEvidenceEffect: DurableJobHandler = async (client, claim) => {
  const command = await client.query<{ settled: boolean }>(
    "SELECT bm.queue_settle_evidence_noop_success($1, $2, $3, $4) AS settled",
    [claim.jobId, claim.attemptNumber, claim.leaseToken, claim.jobVersion]
  );
  if (command.rows[0]?.settled !== true) throw new StaleJobLeaseError();
};

interface RegisteredDurableJob {
  readonly validate: (claim: DurableJobClaim) => void;
  readonly handler: DurableJobHandler;
}

const registeredDurableJobs = new Map<string, RegisteredDurableJob>([
  [`${evidenceNoopJobType}:1`, {
    validate: (claim) => { parseEvidenceNoopJobPayload(
      claim.payload, claim.evidenceId, claim.evidenceObjectVersion
    ); },
    handler: applySyntheticEvidenceEffect
  }]
]);

async function settleClaimFailure(
  client: TenantClient,
  claim: DurableJobClaim,
  message: string
): Promise<"retryable" | "quarantined"> {
  const command = await client.query<{ status: "retryable" | "quarantined" | null }>(
    "SELECT bm.queue_settle_evidence_noop_failure($1, $2, $3, $4, $5) AS status",
    [claim.jobId, claim.attemptNumber, claim.leaseToken, claim.jobVersion, message]
  );
  const status = command.rows[0]?.status;
  if (status !== "retryable" && status !== "quarantined") throw new StaleJobLeaseError();
  return status;
}

export async function executeClaimedDurableJob(
  pool: DatabasePool,
  claim: DurableJobClaim
): Promise<DurableJobRunResult> {
  return withWorkerTransaction(pool, async (client) => {
    const registration = registeredDurableJobs.get(`${claim.jobType}:${claim.handlerVersion}`);
    if (registration === undefined) {
      const error = "Unsupported durable job type or handler version.";
      const status = await settleClaimFailure(client, claim, error);
      return { status, jobId: claim.jobId, error };
    }

    try {
      registration.validate(claim);
    } catch {
      const error = "Registered durable job payload is invalid.";
      const status = await settleClaimFailure(client, claim, error);
      return { status, jobId: claim.jobId, error };
    }

    await client.query("SAVEPOINT durable_job_effect");
    try {
      await registration.handler(client, claim);
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT durable_job_effect");
      const message = boundedError(error);
      const status = await settleClaimFailure(client, claim, message);
      await client.query("RELEASE SAVEPOINT durable_job_effect");
      return { status, jobId: claim.jobId, error: message };
    }
    await client.query("RELEASE SAVEPOINT durable_job_effect");
    return { status: "succeeded", jobId: claim.jobId };
  });
}

export async function processOneEvidenceNoopJob(
  pool: DatabasePool
): Promise<DurableJobRunResult> {
  const result = await claimNextDurableJob(pool);
  if (result.status === "idle") return result;
  if (result.status === "quarantined") {
    return { status: "quarantined", jobId: result.jobId, error: result.error };
  }
  return executeClaimedDurableJob(pool, result.claim);
}

/**
 * Post-#252 audit CP16 (migration 229): per worker consumer, how many jobs are waiting for a retry or quarantined and
 * not resolved. The worker's readiness follows this, so one job succeeding never hides another that is still failed,
 * and a restart does not forget them.
 */
export async function readWorkerUnresolvedFailures(pool: DatabasePool): Promise<Readonly<Record<string, number>>> {
  return withWorkerTransaction(pool, async (client) =>
    (await client.query<{ value: Record<string, number> }>("SELECT bm.worker_unresolved_failures() AS value")).rows[0]?.value ?? {});
}
