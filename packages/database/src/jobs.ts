import type { DatabasePool, TenantClient } from "./pool.js";
import { withWorkerTransaction } from "./pool.js";

export const evidenceJobEnqueuer = "evidence-job-enqueuer";
export const evidenceNoopWorker = "evidence-noop-worker";
export const evidenceReceivedEventType = "internal.evidence.received.v1";
export const evidenceNoopJobType = "internal.evidence.noop.v1";

const canonicalUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const serviceName = /^[a-z][a-z0-9._:-]{0,99}$/u;

interface EvidenceEnqueueEvent {
  readonly event_id: string;
  readonly location_id: string | null;
  readonly aggregate_type: string;
  readonly aggregate_id: string;
  readonly event_type: string;
  readonly schema_version: number;
  readonly payload: unknown;
}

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

function parseEvidenceEnqueuePayload(event: EvidenceEnqueueEvent): {
  readonly evidenceId: string;
  readonly objectVersion: number;
} {
  if (event.event_type !== evidenceReceivedEventType || event.schema_version !== 1 ||
      event.aggregate_type !== "evidence" || !canonicalUuid.test(event.aggregate_id) ||
      !isRecord(event.payload)) {
    throw new TypeError("Unsupported or malformed evidence enqueue event.");
  }
  const keys = Object.keys(event.payload).sort();
  if (keys.length !== 2 || keys[0] !== "evidence_id" || keys[1] !== "evidence_object_version") {
    throw new TypeError("Evidence enqueue payload must contain only the evidence reference.");
  }
  const evidenceId = event.payload.evidence_id;
  const objectVersion = event.payload.evidence_object_version;
  if (typeof evidenceId !== "string" || !canonicalUuid.test(evidenceId) || evidenceId !== event.aggregate_id ||
      typeof objectVersion !== "number" || !Number.isSafeInteger(objectVersion) || objectVersion < 1) {
    throw new TypeError("Evidence enqueue payload reference is invalid.");
  }
  return { evidenceId, objectVersion };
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

async function enqueueEvidenceJob(
  client: TenantClient,
  event: EvidenceEnqueueEvent
): Promise<string> {
  const command = await client.query<{ job_id: string }>(
    "SELECT bm.queue_enqueue_evidence_noop($1) AS job_id",
    [event.event_id]
  );
  const jobId = command.rows[0]?.job_id;
  if (jobId === undefined) throw new Error("Evidence enqueue command did not return durable work.");
  return jobId;
}

async function quarantineEnqueueDelivery(
  client: TenantClient, tenantId: string, eventId: string, error: string
): Promise<void> {
  await client.query(
    `UPDATE bm.outbox_deliveries
        SET status = 'quarantined', attempt_count = attempt_count + 1,
            failed_at = transaction_timestamp(), quarantined_at = transaction_timestamp(),
            locked_at = NULL, last_error = $4
      WHERE tenant_id = $1 AND event_id = $2 AND consumer = $3`,
    [tenantId, eventId, evidenceJobEnqueuer, error]
  );
}

export async function processOneEvidenceJobEnqueue(
  pool: DatabasePool, tenantId: string
): Promise<EvidenceEnqueueResult> {
  return withWorkerTransaction(pool, tenantId, evidenceJobEnqueuer, async (client) => {
    const selected = await client.query<EvidenceEnqueueEvent>(
      `SELECT event.id AS event_id, event.location_id, event.aggregate_type, event.aggregate_id,
              event.event_type, event.schema_version, event.payload
         FROM bm.outbox_deliveries AS delivery
         JOIN bm.outbox_events AS event
           ON event.tenant_id = delivery.tenant_id AND event.id = delivery.event_id
        WHERE delivery.tenant_id = $1 AND delivery.consumer = $2
          AND delivery.status IN ('pending', 'retryable')
          AND delivery.available_at <= transaction_timestamp()
        ORDER BY delivery.available_at, event.occurred_at, event.id
        FOR UPDATE OF delivery SKIP LOCKED
        LIMIT 1`,
      [tenantId, evidenceJobEnqueuer]
    );
    const event = selected.rows[0];
    if (event === undefined) return { status: "idle" };

    try {
      parseEvidenceEnqueuePayload(event);
      const jobId = await enqueueEvidenceJob(client, event);
      return { status: "enqueued", eventId: event.event_id, jobId };
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      const message = boundedError(error);
      await quarantineEnqueueDelivery(client, tenantId, event.event_id, message);
      return { status: "quarantined", eventId: event.event_id, error: message };
    }
  });
}

export async function claimNextDurableJob(
  pool: DatabasePool,
  tenantId: string,
  consumer: string,
  workerService: string,
  leaseDurationSeconds = 30
): Promise<JobClaimResult> {
  if (!serviceName.test(consumer) || !serviceName.test(workerService)) {
    throw new TypeError("Consumer and worker service names must be bounded internal identifiers.");
  }
  if (!Number.isSafeInteger(leaseDurationSeconds) || leaseDurationSeconds < 1 || leaseDurationSeconds > 3600) {
    throw new TypeError("Lease duration must be an integer from 1 through 3600 seconds.");
  }
  return withWorkerTransaction(pool, tenantId, workerService, async (client) => {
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
      readonly worker_service?: string;
      readonly job_version?: number;
    } }>(
      "SELECT bm.queue_claim_next_durable_job($1, $2) AS result",
      [consumer, leaseDurationSeconds]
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
        row.worker_service === undefined || row.job_version === undefined) {
      throw new Error("Queue claim command returned an invalid lease.");
    }
    return {
      status: "claimed",
      claim: {
        tenantId, jobId: row.job_id, locationId: row.location_id ?? null,
        sourceOutboxEventId: row.source_outbox_event_id, consumer: row.consumer,
        jobType: row.job_type, handlerVersion: row.handler_version, payload: row.payload,
        evidenceId: row.evidence_id ?? null, evidenceObjectVersion: row.evidence_object_version ?? null,
        attemptNumber: row.attempt_number, maxAttempts: row.max_attempts,
        leaseToken: row.lease_token, workerService: row.worker_service, jobVersion: row.job_version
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
  code: string,
  message: string,
  terminal: boolean
): Promise<"retryable" | "quarantined"> {
  const functionName = terminal ? "queue_settle_terminal_failure" : "queue_settle_retryable_failure";
  const command = await client.query<{ status: "retryable" | "quarantined" | null }>(
    `SELECT bm.${functionName}($1, $2, $3, $4, $5, $6) AS status`,
    [claim.jobId, claim.attemptNumber, claim.leaseToken, claim.jobVersion, code, message]
  );
  const status = command.rows[0]?.status;
  if (status !== "retryable" && status !== "quarantined") throw new StaleJobLeaseError();
  return status;
}

export async function executeClaimedDurableJob(
  pool: DatabasePool,
  claim: DurableJobClaim
): Promise<DurableJobRunResult> {
  return withWorkerTransaction(pool, claim.tenantId, claim.workerService, async (client) => {
    const payload = JSON.stringify(claim.payload);
    if (payload === undefined) throw new StaleJobLeaseError();
    const active = await client.query(
      `SELECT 1 FROM bm.durable_jobs
        WHERE tenant_id = $1 AND id = $2 AND status = 'running'
          AND lease_token = $3 AND claimed_by_service = $4
          AND location_id IS NOT DISTINCT FROM $5::uuid
          AND source_outbox_event_id = $6 AND consumer = $7
          AND job_type = $8 AND handler_version = $9 AND payload = $10::jsonb
          AND attempt_count = $11 AND max_attempts = $12
          AND evidence_id IS NOT DISTINCT FROM $13::uuid
          AND evidence_object_version IS NOT DISTINCT FROM $14::integer
          AND version = $15
          AND clock_timestamp() < lease_expires_at`,
      [claim.tenantId, claim.jobId, claim.leaseToken, claim.workerService, claim.locationId,
        claim.sourceOutboxEventId, claim.consumer, claim.jobType, claim.handlerVersion,
        payload, claim.attemptNumber, claim.maxAttempts, claim.evidenceId, claim.evidenceObjectVersion,
        claim.jobVersion]
    );
    if (active.rowCount !== 1) throw new StaleJobLeaseError();

    const registration = registeredDurableJobs.get(`${claim.jobType}:${claim.handlerVersion}`);
    if (registration === undefined) {
      const error = "Unsupported durable job type or handler version.";
      const status = await settleClaimFailure(client, claim, "UNSUPPORTED_JOB", error, true);
      return { status, jobId: claim.jobId, error };
    }

    try {
      registration.validate(claim);
    } catch {
      const error = "Registered durable job payload is invalid.";
      const status = await settleClaimFailure(client, claim, "INVALID_JOB_PAYLOAD", error, true);
      return { status, jobId: claim.jobId, error };
    }

    await client.query("SAVEPOINT durable_job_effect");
    try {
      await registration.handler(client, claim);
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT durable_job_effect");
      const message = boundedError(error);
      const status = await settleClaimFailure(client, claim, "HANDLER_FAILED", message, false);
      await client.query("RELEASE SAVEPOINT durable_job_effect");
      return { status, jobId: claim.jobId, error: message };
    }
    await client.query("RELEASE SAVEPOINT durable_job_effect");
    return { status: "succeeded", jobId: claim.jobId };
  });
}

export async function processOneEvidenceNoopJob(
  pool: DatabasePool,
  tenantId: string,
  workerService = "evidence-noop-worker.local"
): Promise<DurableJobRunResult> {
  const result = await claimNextDurableJob(pool, tenantId, evidenceNoopWorker, workerService);
  if (result.status === "idle") return result;
  if (result.status === "quarantined") {
    return { status: "quarantined", jobId: result.jobId, error: result.error };
  }
  return executeClaimedDurableJob(pool, result.claim);
}
