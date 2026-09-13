import { randomUUID } from "node:crypto";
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

interface DurableJobRow {
  readonly id: string;
  readonly location_id: string | null;
  readonly source_outbox_event_id: string;
  readonly dedup_key: string;
  readonly job_type: string;
  readonly handler_version: number;
  readonly payload: unknown;
  readonly evidence_id: string | null;
  readonly evidence_object_version: number | null;
  readonly status: "pending" | "running" | "succeeded" | "retryable" | "quarantined";
  readonly attempt_count: number;
  readonly max_attempts: number;
  readonly lease_token: string | null;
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
  tenantId: string,
  event: EvidenceEnqueueEvent,
  evidenceId: string,
  objectVersion: number
): Promise<string> {
  const evidence = await client.query<{ location_id: string | null }>(
    `SELECT location_id FROM bm.evidence_objects
      WHERE tenant_id = $1 AND id = $2 AND current_object_version = $3`,
    [tenantId, evidenceId, objectVersion]
  );
  const evidenceRow = evidence.rows[0];
  if (evidenceRow === undefined || evidenceRow.location_id !== event.location_id) {
    throw new TypeError("Evidence enqueue scope or object version is invalid.");
  }

  const dedupKey = `evidence:${evidenceId}:object:${objectVersion}:noop:v1`;
  const payload = { evidence_id: evidenceId, evidence_object_version: objectVersion };
  parseEvidenceNoopJobPayload(payload, evidenceId, objectVersion);
  const jobId = randomUUID();
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO bm.durable_jobs
      (tenant_id, id, location_id, source_outbox_event_id, consumer, dedup_key,
       job_type, handler_version, payload, evidence_id, evidence_object_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8::jsonb, $9, $10)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [tenantId, jobId, event.location_id, event.event_id, evidenceNoopWorker, dedupKey,
      evidenceNoopJobType, JSON.stringify(payload), evidenceId, objectVersion]
  );
  let resolvedJobId = inserted.rows[0]?.id;
  if (resolvedJobId === undefined) {
    const existing = await client.query<{
      id: string; location_id: string | null; job_type: string; handler_version: number;
      payload: unknown; evidence_id: string | null; evidence_object_version: number | null;
    }>(
      `SELECT id, location_id, job_type, handler_version, payload, evidence_id, evidence_object_version
         FROM bm.durable_jobs
        WHERE tenant_id = $1 AND consumer = $2 AND dedup_key = $3
        FOR UPDATE`,
      [tenantId, evidenceNoopWorker, dedupKey]
    );
    const row = existing.rows[0];
    if (row === undefined || row.location_id !== event.location_id || row.job_type !== evidenceNoopJobType ||
        row.handler_version !== 1 || row.evidence_id !== evidenceId ||
        row.evidence_object_version !== objectVersion || JSON.stringify(row.payload) !== JSON.stringify(payload)) {
      throw new Error("Durable job deduplication key conflicts with different work.");
    }
    resolvedJobId = row.id;
  }

  const receipt = await client.query<{ job_id: string }>(
    `INSERT INTO bm.job_enqueue_receipts (tenant_id, outbox_event_id, consumer, job_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING
     RETURNING job_id`,
    [tenantId, event.event_id, evidenceJobEnqueuer, resolvedJobId]
  );
  if (receipt.rowCount === 0) {
    const existingReceipt = await client.query<{ job_id: string }>(
      `SELECT job_id FROM bm.job_enqueue_receipts
        WHERE tenant_id = $1 AND outbox_event_id = $2 AND consumer = $3`,
      [tenantId, event.event_id, evidenceJobEnqueuer]
    );
    if (existingReceipt.rows[0]?.job_id !== resolvedJobId) {
      throw new Error("Outbox event is already linked to different durable work.");
    }
  }

  await client.query(
    `INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT DO NOTHING`,
    [tenantId, evidenceJobEnqueuer, event.event_id, JSON.stringify({ job_id: resolvedJobId })]
  );
  return resolvedJobId;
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
      const parsed = parseEvidenceEnqueuePayload(event);
      const jobId = await enqueueEvidenceJob(client, tenantId, event, parsed.evidenceId, parsed.objectVersion);
      await client.query(
        `UPDATE bm.outbox_deliveries
            SET status = 'processed', attempt_count = attempt_count + 1,
                locked_at = NULL, processed_at = transaction_timestamp(), last_error = NULL
          WHERE tenant_id = $1 AND event_id = $2 AND consumer = $3`,
        [tenantId, event.event_id, evidenceJobEnqueuer]
      );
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
    const selected = await client.query<DurableJobRow>(
      `SELECT id, location_id, source_outbox_event_id, dedup_key, job_type, handler_version,
              payload, evidence_id, evidence_object_version, status, attempt_count,
              max_attempts, lease_token
         FROM bm.durable_jobs
        WHERE tenant_id = $1 AND consumer = $2 AND (
          (status IN ('pending', 'retryable') AND available_at <= transaction_timestamp()) OR
          (status = 'running' AND lease_expires_at <= transaction_timestamp())
        )
        ORDER BY available_at, created_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT 1`,
      [tenantId, consumer]
    );
    const job = selected.rows[0];
    if (job === undefined) return { status: "idle" };

    if (job.status === "running") {
      const expiredAttempt = await client.query(
        `UPDATE bm.job_attempts
            SET outcome = 'lease_expired', completed_at = transaction_timestamp(),
                error_code = 'LEASE_EXPIRED', error_message = 'Worker lease expired before durable completion.'
          WHERE tenant_id = $1 AND job_id = $2 AND attempt_number = $3 AND lease_token = $4 AND outcome = 'running'`,
        [tenantId, job.id, job.attempt_count, job.lease_token]
      );
      if (expiredAttempt.rowCount !== 1) {
        throw new Error("Expired durable job is missing its active attempt record.");
      }
      if (job.attempt_count >= job.max_attempts) {
        await client.query(
          `UPDATE bm.durable_jobs
              SET status = 'quarantined', claimed_at = NULL, lease_expires_at = NULL,
                  lease_token = NULL, claimed_by_service = NULL, failed_at = transaction_timestamp(),
                  quarantined_at = transaction_timestamp(), last_error_code = 'LEASE_EXPIRED',
                  last_error_message = 'Worker lease expired at the maximum attempt count.', version = version + 1
            WHERE tenant_id = $1 AND id = $2`,
          [tenantId, job.id]
        );
        return { status: "quarantined", jobId: job.id, error: "Worker lease expired at the maximum attempt count." };
      }
      await client.query(
        `UPDATE bm.durable_jobs
            SET status = 'retryable', claimed_at = NULL, lease_expires_at = NULL,
                lease_token = NULL, claimed_by_service = NULL, available_at = transaction_timestamp(),
                failed_at = transaction_timestamp(), last_error_code = 'LEASE_EXPIRED',
                last_error_message = 'Worker lease expired before durable completion.', version = version + 1
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, job.id]
      );
    }

    const leaseToken = randomUUID();
    const claimed = await client.query<{
      id: string; location_id: string | null; source_outbox_event_id: string; job_type: string;
      handler_version: number; payload: unknown; attempt_count: number; max_attempts: number;
      evidence_id: string | null; evidence_object_version: number | null;
      claimed_at: Date; lease_expires_at: Date;
    }>(
      `UPDATE bm.durable_jobs
          SET status = 'running', attempt_count = attempt_count + 1,
              claimed_at = transaction_timestamp(),
              lease_expires_at = transaction_timestamp() + $3 * interval '1 second',
              lease_token = $4, claimed_by_service = $5, failed_at = NULL,
              quarantined_at = NULL, last_error_code = NULL, last_error_message = NULL,
              version = version + 1
        WHERE tenant_id = $1 AND id = $2
        RETURNING id, location_id, source_outbox_event_id, job_type, handler_version,
                  payload, evidence_id, evidence_object_version, attempt_count, max_attempts,
                  claimed_at, lease_expires_at`,
      [tenantId, job.id, leaseDurationSeconds, leaseToken, workerService]
    );
    const row = claimed.rows[0];
    if (row === undefined) throw new Error("Durable job claim did not persist.");
    await client.query(
      `INSERT INTO bm.job_attempts
        (tenant_id, job_id, attempt_number, lease_token, worker_service, claimed_at, lease_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [tenantId, row.id, row.attempt_count, leaseToken, workerService, row.claimed_at, row.lease_expires_at]
    );
    return {
      status: "claimed",
      claim: {
        tenantId, jobId: row.id, locationId: row.location_id,
        sourceOutboxEventId: row.source_outbox_event_id, consumer,
        jobType: row.job_type, handlerVersion: row.handler_version, payload: row.payload,
        evidenceId: row.evidence_id, evidenceObjectVersion: row.evidence_object_version,
        attemptNumber: row.attempt_count, maxAttempts: row.max_attempts,
        leaseToken, workerService
      }
    };
  });
}

type DurableJobHandler = (client: TenantClient, claim: DurableJobClaim) => Promise<void>;

const applySyntheticEvidenceEffect: DurableJobHandler = async (client, claim) => {
  await client.query(
    `INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT DO NOTHING`,
    [claim.tenantId, evidenceNoopWorker, claim.sourceOutboxEventId,
      JSON.stringify({ handled: true, job_id: claim.jobId })]
  );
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
  const quarantined = terminal || claim.attemptNumber >= claim.maxAttempts;
  const status = quarantined ? "quarantined" : "retryable";
  const outcome = status;
  const delaySeconds = Math.min(60, 2 ** (claim.attemptNumber - 1));
  const attempt = await client.query(
    `UPDATE bm.job_attempts
        SET outcome = $5, completed_at = transaction_timestamp(), error_code = $6, error_message = $7
      WHERE tenant_id = $1 AND job_id = $2 AND attempt_number = $3 AND lease_token = $4
        AND outcome = 'running' AND clock_timestamp() < lease_expires_at`,
    [claim.tenantId, claim.jobId, claim.attemptNumber, claim.leaseToken, outcome, code, message]
  );
  const job = await client.query(
    `UPDATE bm.durable_jobs
        SET status = $5, claimed_at = NULL, lease_expires_at = NULL, lease_token = NULL,
            claimed_by_service = NULL, available_at = transaction_timestamp() + $6 * interval '1 second',
            failed_at = transaction_timestamp(), quarantined_at = CASE WHEN $5 = 'quarantined' THEN transaction_timestamp() ELSE NULL END,
            last_error_code = $7, last_error_message = $8, version = version + 1
      WHERE tenant_id = $1 AND id = $2 AND status = 'running' AND lease_token = $3
        AND claimed_by_service = $4 AND clock_timestamp() < lease_expires_at`,
    [claim.tenantId, claim.jobId, claim.leaseToken, claim.workerService, status, delaySeconds, code, message]
  );
  if (attempt.rowCount !== 1 || job.rowCount !== 1) throw new StaleJobLeaseError();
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
          AND clock_timestamp() < lease_expires_at
        FOR UPDATE`,
      [claim.tenantId, claim.jobId, claim.leaseToken, claim.workerService, claim.locationId,
        claim.sourceOutboxEventId, claim.consumer, claim.jobType, claim.handlerVersion,
        payload, claim.attemptNumber, claim.maxAttempts, claim.evidenceId, claim.evidenceObjectVersion]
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

    const attempt = await client.query(
      `UPDATE bm.job_attempts
          SET outcome = 'succeeded', completed_at = transaction_timestamp()
        WHERE tenant_id = $1 AND job_id = $2 AND attempt_number = $3 AND lease_token = $4
          AND outcome = 'running' AND clock_timestamp() < lease_expires_at`,
      [claim.tenantId, claim.jobId, claim.attemptNumber, claim.leaseToken]
    );
    const job = await client.query(
      `UPDATE bm.durable_jobs
          SET status = 'succeeded', claimed_at = NULL, lease_expires_at = NULL,
              lease_token = NULL, claimed_by_service = NULL, succeeded_at = transaction_timestamp(),
              version = version + 1
        WHERE tenant_id = $1 AND id = $2 AND status = 'running' AND lease_token = $3
          AND claimed_by_service = $4 AND clock_timestamp() < lease_expires_at`,
      [claim.tenantId, claim.jobId, claim.leaseToken, claim.workerService]
    );
    if (attempt.rowCount !== 1 || job.rowCount !== 1) throw new StaleJobLeaseError();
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
