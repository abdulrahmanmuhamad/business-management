import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  claimNextEvidenceVerificationJob,
  commitEvidenceContent,
  createDatabasePool,
  createTenantFoundation,
  delegatePermission,
  findEvidenceDuplicateCandidates,
  getAuthorizedEvidenceRecord,
  getEvidenceContentReplay,
  getEvidenceOperation,
  listEvidenceReconciliationMarkers,
  processOneEvidenceVerificationJobEnqueue,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  recordEvidenceReconciliationMarker,
  settleEvidenceVerificationFailure,
  startEvidenceIntake,
  type EvidenceCommitResult,
  type EvidenceIntakeResult,
  type EvidenceVerificationClaim
} from "@bm/database";
import {
  approveSupportGrant,
  requestSupportGrant,
  revokeSupportGrant
} from "../legacy-support-fixture.js";
import {
  buildPrivateEvidenceObjectKey,
  createLocalPrivateObjectStorage,
  digestPrivateObject,
  EvidenceContentInspector,
  PrivateObjectConflictError,
  sha256Bytes,
  type PrivateObjectStorage
} from "@bm/integrations";
import type { EvidenceMediaType } from "@bm/domain";
import { processOneEvidenceVerificationWork } from "../../apps/worker/src/evidence-verification.js";
import {
  qaEmptyScanJpegBytes,
  qaFakeSosMetadataJpegBytes,
  qaMalformedJpegBytes,
  qaMalformedPdfBytes,
  qaMalformedPngBytes,
  qaMissingSosJpegBytes,
  validCsvBytes,
  validJpegBytes,
  validPdfBytes,
  validPngBytes
} from "../fixtures/evidence-formats.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
const inspectorUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || workerUrl === undefined || inspectorUrl === undefined) {
  throw new Error("BM-008 integration tests require all three isolated test database URLs.");
}

const pool = createDatabasePool(runtimeUrl);
const workerPool = createDatabasePool(workerUrl);
const inspectorPool = createDatabasePool(inspectorUrl);

interface Fixture {
  readonly tenantId: string;
  readonly actorId: string;
  readonly membershipId: string;
  readonly legalEntityId: string;
  readonly locationId: string;
  readonly otherLocationId: string;
}

interface Sample {
  readonly filename: string;
  readonly mediaType: EvidenceMediaType;
  readonly byteSize: number;
  readonly sha256: string;
  body(): AsyncIterable<Uint8Array>;
}

const pdfSample = byteSample("synthetic-report.pdf", "application/pdf", validPdfBytes, 7);
const validSamples = [
  pdfSample,
  byteSample("synthetic-photo.jpg", "image/jpeg", validJpegBytes, 11),
  byteSample("synthetic-image.png", "image/png", validPngBytes, 5),
  byteSample("synthetic-data.csv", "text/csv", validCsvBytes, 4)
] as const;
const malformedSamples = [
  byteSample("malformed-marker-document.pdf", "application/pdf", qaMalformedPdfBytes, 5),
  byteSample("malformed-marker-image.jpg", "image/jpeg", qaMalformedJpegBytes, 3),
  byteSample("missing-sos-image.jpg", "image/jpeg", qaMissingSosJpegBytes, 13),
  byteSample("empty-scan-image.jpg", "image/jpeg", qaEmptyScanJpegBytes, 17),
  byteSample("fake-sos-metadata-image.jpg", "image/jpeg", qaFakeSosMetadataJpegBytes, 19),
  byteSample("malformed-crc-image.png", "image/png", qaMalformedPngBytes, 4)
] as const;
let root: string;
let storage: PrivateObjectStorage;
let tenantA: Fixture;
let tenantB: Fixture;

function byteSample(
  filename: string,
  mediaType: EvidenceMediaType,
  bytes: Uint8Array,
  chunkSize = 64 * 1024
): Sample {
  return {
    filename,
    mediaType,
    byteSize: bytes.byteLength,
    sha256: sha256Bytes(bytes),
    body: () => (async function* () {
      for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
        yield bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
      }
    })()
  };
}

function repeatedAsciiSample(byteSize: number): Sample {
  const chunk = new Uint8Array(64 * 1024).fill(0x61);
  const digest = createHash("sha256");
  for (let offset = 0; offset < byteSize; offset += chunk.byteLength) {
    digest.update(chunk.subarray(0, Math.min(chunk.byteLength, byteSize - offset)));
  }
  return {
    filename: "large-synthetic.csv",
    mediaType: "text/csv",
    byteSize,
    sha256: digest.digest("hex"),
    body: () => (async function* () {
      for (let offset = 0; offset < byteSize; offset += chunk.byteLength) {
        yield chunk.subarray(0, Math.min(chunk.byteLength, byteSize - offset));
      }
    })()
  };
}

async function fixture(label: string): Promise<Fixture> {
  const tenantId = randomUUID();
  const actorId = await provisionIdentity(pool, {
    name: `Synthetic BM-008 ${label} owner`,
    email: `bm008-${label.toLowerCase()}-${randomUUID()}@example.invalid`,
    emailVerified: true
  });
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  const otherLocationId = randomUUID();
  await createTenantFoundation(pool, {
    tenantId,
    tenantName: `Synthetic BM-008 ${label} tenant`,
    legalEntityId,
    legalEntityName: `Synthetic BM-008 ${label} entity`,
    locationId,
    locationName: `Synthetic BM-008 ${label} primary location`,
    locationType: "gas_station",
    timezone: "America/New_York",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  const membershipId = await provisionTenantPrimaryOwner(pool, tenantId, actorId);
  await inspectorPool.query(
    `INSERT INTO bm.locations
      (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
       currency_precision,pnc_window_cutoff,business_day_cutoff)
     VALUES ($1,$2,$3,$4,'gas_station','America/New_York','USD',2,'22:00','04:00')`,
    [tenantId, otherLocationId, legalEntityId, `Synthetic BM-008 ${label} other location`]
  );
  return { tenantId, actorId, membershipId, legalEntityId, locationId, otherLocationId };
}

function actor(selected: Fixture, actorId = selected.actorId, supportGrantId?: string) {
  return {
    tenantId: selected.tenantId,
    actorId,
    ...(supportGrantId === undefined ? {} : { supportGrantId })
  };
}

async function start(
  selected: Fixture,
  sample: Sample,
  overrides: Partial<Parameters<typeof startEvidenceIntake>[1]> = {}
): Promise<EvidenceIntakeResult> {
  return startEvidenceIntake(pool, {
    ...actor(selected),
    locationId: selected.locationId,
    originalFilename: sample.filename,
    declaredMediaType: sample.mediaType,
    declaredByteSize: sample.byteSize,
    declaredChecksumSha256: sample.sha256,
    purpose: "pos_report",
    idempotencyKey: randomUUID(),
    ...overrides
  });
}

async function storeOriginal(
  selected: Fixture,
  intake: EvidenceIntakeResult,
  sample: Sample,
  selectedStorage = storage
) {
  const key = buildPrivateEvidenceObjectKey({
    tenantId: selected.tenantId,
    evidenceId: intake.id,
    objectVersion: 1
  });
  const inspector = new EvidenceContentInspector({
    filename: sample.filename,
    mediaType: sample.mediaType,
    byteSize: sample.byteSize,
    sha256: sample.sha256,
    purpose: "pos_report"
  });
  const stored = await selectedStorage.put({
    tenantId: selected.tenantId,
    evidenceId: intake.id,
    objectVersion: 1,
    key,
    mediaType: sample.mediaType,
    expectedByteSize: BigInt(sample.byteSize),
    expectedSha256: sample.sha256,
    body: inspector.inspect(sample.body())
  });
  return { stored, inspection: await inspector.finalize() };
}

async function storeBypassingIngress(
  selected: Fixture,
  intake: EvidenceIntakeResult,
  sample: Sample
) {
  const key = buildPrivateEvidenceObjectKey({
    tenantId: selected.tenantId,
    evidenceId: intake.id,
    objectVersion: 1
  });
  return storage.put({
    tenantId: selected.tenantId,
    evidenceId: intake.id,
    objectVersion: 1,
    key,
    mediaType: sample.mediaType,
    expectedByteSize: BigInt(sample.byteSize),
    expectedSha256: sample.sha256,
    body: sample.body()
  });
}

async function commitStored(
  selected: Fixture,
  intake: EvidenceIntakeResult,
  sample: Sample,
  published: Awaited<ReturnType<typeof storeOriginal>>,
  idempotencyKey = randomUUID(),
  overrides: Partial<Parameters<typeof commitEvidenceContent>[1]> = {}
): Promise<EvidenceCommitResult> {
  return commitEvidenceContent(pool, {
    ...actor(selected),
    evidenceId: intake.id,
    expectedEvidenceVersion: intake.version,
    objectVersion: 1,
    actualMediaType: published.inspection.actualMediaType,
    actualByteSize: sample.byteSize,
    actualChecksumSha256: sample.sha256,
    storageProvider: published.stored.provider,
    storageKey: published.stored.key,
    ...(published.stored.providerObjectVersion === undefined ? {} : {
      providerObjectVersion: published.stored.providerObjectVersion
    }),
    idempotencyKey,
    ...overrides
  });
}

async function enqueueExpected(eventId: string): Promise<string> {
  for (let index = 0; index < 500; index += 1) {
    const result = await processOneEvidenceVerificationJobEnqueue(workerPool);
    if (result.status === "idle") break;
    if (result.status === "enqueued" && result.eventId === eventId) return result.jobId;
  }
  throw new Error("Expected BM-008 verification event was not enqueued.");
}

async function enqueueExpectedMany(eventIds: readonly string[]): Promise<Map<string, string>> {
  const pending = new Set(eventIds);
  const jobsByEventId = new Map<string, string>();

  for (let index = 0; index < 500 && pending.size > 0; index += 1) {
    const result = await processOneEvidenceVerificationJobEnqueue(workerPool);
    if (result.status === "idle") break;
    if (result.status === "enqueued" && pending.has(result.eventId)) {
      jobsByEventId.set(result.eventId, result.jobId);
      pending.delete(result.eventId);
    }
  }

  if (pending.size > 0) {
    throw new Error(
      `Expected BM-008 verification events were not enqueued: ${[...pending].join(", ")}`
    );
  }

  return jobsByEventId;
}

async function processExpected(jobId: string): Promise<void> {
  for (let index = 0; index < 500; index += 1) {
    const result = await processOneEvidenceVerificationWork(workerPool, storage);
    if (result.status === "idle") break;
    if (result.jobId === jobId && result.status === "succeeded") return;
  }
  throw new Error("Expected BM-008 verification job was not completed.");
}

async function processExpectedMany(jobIds: readonly string[]): Promise<void> {
  const pending = new Set(jobIds);

  for (let index = 0; index < 500 && pending.size > 0; index += 1) {
    const result = await processOneEvidenceVerificationWork(workerPool, storage);
    if (result.status === "idle") break;
    if (!pending.has(result.jobId)) continue;
    if (result.status !== "succeeded") {
      throw new Error(
        `Expected BM-008 verification job ${result.jobId} to succeed, got ${result.status}.`
      );
    }
    pending.delete(result.jobId);
  }

  if (pending.size > 0) {
    throw new Error(
      `Expected BM-008 verification jobs were not completed: ${[...pending].join(", ")}`
    );
  }
}

async function processExpectedResult(jobId: string) {
  for (let index = 0; index < 500; index += 1) {
    const result = await processOneEvidenceVerificationWork(workerPool, storage);
    if (result.status === "idle") break;
    if (result.jobId === jobId) return result;
  }
  throw new Error("Expected BM-008 verification job did not settle.");
}

async function processExpectedStructuralFailure(jobId: string) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = await processExpectedResult(jobId);
    if (result.status === "quarantined") return result;
    expect(result).toMatchObject({
      status: "retryable",
      jobId,
      error: "Private evidence content is structurally invalid."
    });
    const state = await inspectorPool.query<{ available_at: Date }>(
      "SELECT available_at FROM bm.durable_jobs WHERE id=$1",
      [jobId]
    );
    const availableAt = state.rows[0]?.available_at;
    if (availableAt === undefined) throw new Error("Expected retryable verification job was not found.");
    await delay(Math.max(1, availableAt.getTime() - Date.now() + 50));
  }
  throw new Error("Structurally invalid evidence did not reach Foundation quarantine.");
}

async function failExpected(jobId: string, unavailable: PrivateObjectStorage): Promise<void> {
  for (let index = 0; index < 500; index += 1) {
    const result = await processOneEvidenceVerificationWork(workerPool, unavailable);
    if (result.status === "idle") break;
    if (result.jobId === jobId) {
      expect(result).toMatchObject({ status: "retryable", jobId });
      return;
    }
  }
  throw new Error("Expected BM-008 verification job was not failed for retry.");
}

async function claimExpected(jobId: string, leaseSeconds = 30): Promise<EvidenceVerificationClaim> {
  for (let index = 0; index < 500; index += 1) {
    const result = await claimNextEvidenceVerificationJob(workerPool, leaseSeconds);
    if (result.status === "idle") break;
    if (result.status === "claimed" && result.claim.jobId === jobId) return result.claim;
    if (result.status === "claimed") {
      await settleEvidenceVerificationFailure(workerPool, result.claim, "Synthetic unrelated test work.");
    }
  }
  throw new Error("Expected BM-008 verification job was not claimable.");
}

async function createSupportGrant(
  selected: Fixture,
  administratorId: string,
  mode: "READ_ONLY" | "FULL",
  options: { readonly startsAt?: Date; readonly endsAt?: Date } = {}
): Promise<string> {
  const grantId = await requestSupportGrant(pool, {
    tenantId: selected.tenantId,
    administratorUserId: administratorId,
    mode,
    locations: [selected.locationId],
    features: ["evidence"],
    actions: mode === "READ_ONLY" ? ["view"] : ["view", "create"],
    fields: ["evidence"],
    startsAt: options.startsAt ?? new Date(Date.now() - 60_000),
    endsAt: options.endsAt ?? new Date(Date.now() + 3_600_000),
    idempotencyKey: randomUUID()
  });
  await approveSupportGrant(pool, {
    tenantId: selected.tenantId,
    grantId,
    ownerUserId: selected.actorId,
    authMethod: "passkey",
    expectedVersion: 1,
    idempotencyKey: randomUUID()
  });
  return grantId;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "bm008-private-integration-"));
  storage = createLocalPrivateObjectStorage(root);
  [tenantA, tenantB] = await Promise.all([fixture("A"), fixture("B")]);
});

afterAll(async () => {
  await Promise.all([pool.end(), workerPool.end(), inspectorPool.end()]);
  await rm(root, { recursive: true, force: true });
});

describe("BM-008 private evidence ingestion", () => {
  it("converges intake/content commands and completes a real clean round trip", async () => {
    const intakeKey = randomUUID();
    const input = {
      ...actor(tenantA), locationId: tenantA.locationId,
      originalFilename: pdfSample.filename, declaredMediaType: pdfSample.mediaType,
      declaredByteSize: pdfSample.byteSize, declaredChecksumSha256: pdfSample.sha256,
      purpose: "pos_report" as const, idempotencyKey: intakeKey
    };
    const intake = await startEvidenceIntake(pool, input);
    await expect(startEvidenceIntake(pool, input)).resolves.toEqual(intake);
    await expect(startEvidenceIntake(pool, {
      ...input, originalFilename: "changed.pdf"
    })).rejects.toMatchObject({ code: "23505" });

    const beforeContent = await inspectorPool.query(
      "SELECT current_object_version FROM bm.evidence_objects WHERE tenant_id=$1 AND id=$2",
      [tenantA.tenantId, intake.id]
    );
    expect(beforeContent.rows).toEqual([{ current_object_version: null }]);

    const published = await storeOriginal(tenantA, intake, pdfSample);
    const contentKey = randomUUID();
    const committed = await commitStored(tenantA, intake, pdfSample, published, contentKey);
    await expect(commitStored(tenantA, intake, pdfSample, published, contentKey)).resolves.toEqual(committed);
    await expect(getEvidenceContentReplay(pool, {
      ...actor(tenantA), evidenceId: intake.id, idempotencyKey: contentKey
    })).resolves.toMatchObject({
      status: "replay", objectVersion: 1, actualByteSize: pdfSample.byteSize,
      actualChecksumSha256: pdfSample.sha256
    });
    await expect(getEvidenceOperation(pool, {
      ...actor(tenantA), operationId: committed.operation_id
    })).resolves.toMatchObject({ state: "queued" });

    const jobId = await enqueueExpected(committed.outbox_event_id);
    await processExpected(jobId);
    await expect(getEvidenceOperation(pool, {
      ...actor(tenantA), operationId: committed.operation_id
    })).resolves.toMatchObject({ state: "succeeded" });
    await expect(getAuthorizedEvidenceRecord(pool, {
      ...actor(tenantA), evidenceId: intake.id
    })).resolves.toMatchObject({
      id: intake.id, version: 3, objectVersion: 1, status: "clean",
      mediaType: "application/pdf", byteSize: String(pdfSample.byteSize), sha256: pdfSample.sha256
    });

    const opened = await storage.open({
      tenantId: tenantA.tenantId, evidenceId: intake.id, objectVersion: 1,
      key: published.stored.key,
      ...(published.stored.providerObjectVersion === undefined ? {} : {
        providerObjectVersion: published.stored.providerObjectVersion
      })
    });
    await expect(digestPrivateObject(opened.body)).resolves.toEqual({
      byteSize: BigInt(pdfSample.byteSize), sha256: pdfSample.sha256
    });

    const counts = await inspectorPool.query<{
      versions: string; operations: string; verify_events: string; deliveries: string;
      jobs: string; effects: string;
    }>(
      `SELECT
         (SELECT count(*) FROM bm.evidence_object_versions WHERE tenant_id=$1 AND evidence_id=$2) AS versions,
         (SELECT count(*) FROM bm.evidence_async_operations WHERE tenant_id=$1 AND evidence_id=$2) AS operations,
         (SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2
           AND event_type='internal.evidence.verify.v2') AS verify_events,
         (SELECT count(*) FROM bm.outbox_deliveries delivery JOIN bm.outbox_events event
           ON event.tenant_id=delivery.tenant_id AND event.id=delivery.event_id
           WHERE event.tenant_id=$1 AND event.aggregate_id=$2
             AND delivery.consumer='evidence-verify-job-enqueuer') AS deliveries,
         (SELECT count(*) FROM bm.durable_jobs WHERE tenant_id=$1 AND evidence_id=$2
           AND consumer='evidence-verify-worker') AS jobs,
         (SELECT count(*) FROM bm.consumer_effects effect JOIN bm.outbox_events event
           ON event.tenant_id=effect.tenant_id AND event.id=effect.event_id
           WHERE event.tenant_id=$1 AND event.aggregate_id=$2
             AND effect.consumer='evidence-verify-worker') AS effects`,
      [tenantA.tenantId, intake.id]
    );
    expect(counts.rows[0]).toEqual({
      versions: "1", operations: "1", verify_events: "1", deliveries: "1", jobs: "1", effects: "1"
    });
  });

  it.each(validSamples)("verifies genuine $mediaType bytes clean in the independent worker", async (sample) => {
    const intake = await start(tenantA, sample);
    const published = await storeOriginal(tenantA, intake, sample);
    const committed = await commitStored(tenantA, intake, sample, published);
    const result = await processExpectedResult(await enqueueExpected(committed.outbox_event_id));
    expect(result).toMatchObject({ status: "succeeded", lifecycle: "clean" });
    await expect(getAuthorizedEvidenceRecord(pool, {
      ...actor(tenantA), evidenceId: intake.id
    })).resolves.toMatchObject({
      status: "clean",
      mediaType: sample.mediaType,
      byteSize: String(sample.byteSize),
      sha256: sample.sha256
    });
  });

  it.each(malformedSamples)(
    "rejects malformed $filename ($mediaType) at ingress before publication or commit",
    async (sample) => {
      const intake = await start(tenantA, sample);
      await expect(storeOriginal(tenantA, intake, sample)).rejects.toMatchObject({
        code: "MALFORMED_CONTENT"
      });
      const key = buildPrivateEvidenceObjectKey({
        tenantId: tenantA.tenantId, evidenceId: intake.id, objectVersion: 1
      });
      await expect(storage.open({
        tenantId: tenantA.tenantId,
        evidenceId: intake.id,
        objectVersion: 1,
        key
      })).rejects.toBeDefined();
      const state = await inspectorPool.query(
        `SELECT current_object_version,
          (SELECT count(*)::int FROM bm.evidence_object_versions version
            WHERE version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id) AS versions,
          (SELECT count(*)::int FROM bm.evidence_async_operations operation
            WHERE operation.tenant_id=evidence.tenant_id AND operation.evidence_id=evidence.id) AS operations,
          (SELECT count(*)::int FROM bm.outbox_events event
            WHERE event.tenant_id=evidence.tenant_id AND event.aggregate_id=evidence.id
              AND event.event_type='internal.evidence.verify.v2') AS verify_events,
          (SELECT count(*)::int FROM bm.outbox_deliveries delivery
            JOIN bm.outbox_events event
              ON event.tenant_id=delivery.tenant_id AND event.id=delivery.event_id
            WHERE event.tenant_id=evidence.tenant_id AND event.aggregate_id=evidence.id
              AND delivery.consumer='evidence-verify-job-enqueuer') AS verification_deliveries,
          (SELECT count(*)::int FROM bm.durable_jobs job
            WHERE job.tenant_id=evidence.tenant_id AND job.evidence_id=evidence.id) AS jobs,
          (SELECT count(*)::int FROM bm.outbox_events event
            WHERE event.tenant_id=evidence.tenant_id AND event.aggregate_id=evidence.id
              AND event.event_type='evidence.accepted.v1') AS accepted_events
         FROM bm.evidence_objects evidence WHERE tenant_id=$1 AND id=$2`,
        [tenantA.tenantId, intake.id]
      );
      expect(state.rows).toEqual([{
        current_object_version: null, versions: 0, operations: 0, verify_events: 0,
        verification_deliveries: 0, jobs: 0, accepted_events: 0
      }]);
    }
  );

  it.each(malformedSamples)(
    "keeps stored malformed $filename ($mediaType) non-clean when worker hash and size match",
    async (sample) => {
      const intake = await start(tenantA, sample);
      const stored = await storeBypassingIngress(tenantA, intake, sample);
      const committed = await commitEvidenceContent(pool, {
        ...actor(tenantA),
        evidenceId: intake.id,
        expectedEvidenceVersion: intake.version,
        objectVersion: 1,
        actualMediaType: sample.mediaType,
        actualByteSize: sample.byteSize,
        actualChecksumSha256: sample.sha256,
        storageProvider: stored.provider,
        storageKey: stored.key,
        ...(stored.providerObjectVersion === undefined ? {} : {
          providerObjectVersion: stored.providerObjectVersion
        }),
        idempotencyKey: randomUUID()
      });
      const jobId = await enqueueExpected(committed.outbox_event_id);
      const result = await processExpectedStructuralFailure(jobId);
      expect(result).toMatchObject({
        status: "quarantined",
        jobId,
        error: "Private evidence content is structurally invalid."
      });

      const authoritative = await inspectorPool.query<{
        byte_size: string;
        checksum_sha256: string;
        status: string;
        job_status: string;
        attempt_count: number;
        operation_state: string;
        operation_error_code: string;
        effects: number;
        accepted_events: number;
        clean_transitions: number;
      }>(
        `SELECT version.byte_size::text,version.checksum_sha256,evidence.status,
          (SELECT job.status FROM bm.durable_jobs job WHERE job.id=$3) AS job_status,
          (SELECT job.attempt_count FROM bm.durable_jobs job WHERE job.id=$3) AS attempt_count,
          (SELECT operation.state FROM bm.evidence_async_operations operation
            WHERE operation.job_id=$3) AS operation_state,
          (SELECT operation.error_code FROM bm.evidence_async_operations operation
            WHERE operation.job_id=$3) AS operation_error_code,
          (SELECT count(*)::int FROM bm.consumer_effects effect
            WHERE effect.event_id=committed.outbox_event_id
              AND effect.consumer='evidence-verify-worker') AS effects,
          (SELECT count(*)::int FROM bm.outbox_events event
            WHERE event.tenant_id=evidence.tenant_id
              AND event.aggregate_id=evidence.id
              AND event.event_type='evidence.accepted.v1') AS accepted_events,
          (SELECT count(*)::int FROM bm.audit_events audit
            WHERE audit.tenant_id=evidence.tenant_id
              AND audit.record_id=evidence.id
              AND audit.action='evidence.verification_clean') AS clean_transitions
           FROM bm.evidence_object_versions version
           JOIN bm.evidence_objects evidence
             ON evidence.tenant_id=version.tenant_id AND evidence.id=version.evidence_id
          CROSS JOIN (SELECT $4::uuid AS outbox_event_id) committed
          WHERE version.tenant_id=$1 AND version.evidence_id=$2 AND version.object_version=1`,
        [tenantA.tenantId, intake.id, jobId, committed.outbox_event_id]
      );
      expect(authoritative.rows).toEqual([{
        byte_size: String(sample.byteSize),
        checksum_sha256: sample.sha256,
        status: "quarantined",
        job_status: "quarantined",
        attempt_count: 3,
        operation_state: "failed",
        operation_error_code: "HANDLER_FAILED",
        effects: 0,
        accepted_events: 0,
        clean_transitions: 0
      }]);

      const attempts = await inspectorPool.query<{ attempt_number: number; outcome: string }>(
        `SELECT attempt_number,outcome FROM bm.job_attempts
          WHERE tenant_id=$1 AND job_id=$2 ORDER BY attempt_number`,
        [tenantA.tenantId, jobId]
      );
      expect(attempts.rows).toEqual([
        { attempt_number: 1, outcome: "retryable" },
        { attempt_number: 2, outcome: "retryable" },
        { attempt_number: 3, outcome: "quarantined" }
      ]);
    }
  );

  it("conflicts a changed command replay and never overwrites an occupied immutable key", async () => {
    const intake = await start(tenantA, pdfSample);
    const published = await storeOriginal(tenantA, intake, pdfSample);
    const commandKey = randomUUID();
    const committed = await commitStored(tenantA, intake, pdfSample, published, commandKey);
    await expect(commitStored(tenantA, intake, pdfSample, published, commandKey, {
      actualChecksumSha256: "b".repeat(64)
    })).rejects.toMatchObject({ code: "23505" });

    const changed = byteSample("synthetic-report.pdf", "application/pdf",
      new Uint8Array(Buffer.concat([Buffer.from(validPdfBytes), Buffer.from("\n")])));
    await expect(storage.put({
      tenantId: tenantA.tenantId,
      evidenceId: intake.id,
      objectVersion: 1,
      key: published.stored.key,
      mediaType: changed.mediaType,
      expectedByteSize: BigInt(changed.byteSize),
      expectedSha256: changed.sha256,
      body: changed.body()
    })).rejects.toBeInstanceOf(PrivateObjectConflictError);
    await processExpected(await enqueueExpected(committed.outbox_event_id));
  });

  it("keeps pre-publication failures uncommitted and reconciles a retained post-publication object", async () => {
    const intake = await start(tenantA, pdfSample);
    const failedStorage: PrivateObjectStorage = {
      put: async () => { throw new Error("synthetic private storage failure"); },
      open: (input) => storage.open(input)
    };
    await expect(storeOriginal(tenantA, intake, pdfSample, failedStorage))
      .rejects.toThrow("synthetic private storage failure");
    let versions = await inspectorPool.query(
      "SELECT object_version FROM bm.evidence_object_versions WHERE tenant_id=$1 AND evidence_id=$2",
      [tenantA.tenantId, intake.id]
    );
    expect(versions.rowCount).toBe(0);

    const published = await storeOriginal(tenantA, intake, pdfSample);
    const commandKey = randomUUID();
    await expect(commitStored(tenantA, intake, pdfSample, published, commandKey, {
      expectedEvidenceVersion: 99
    })).rejects.toMatchObject({ code: "40001" });
    await recordEvidenceReconciliationMarker(pool, {
      ...actor(tenantA), evidenceId: intake.id, objectVersion: 1,
      storageProvider: published.stored.provider, storageKey: published.stored.key,
      observedByteSize: pdfSample.byteSize, observedChecksumSha256: pdfSample.sha256,
      ...(published.stored.providerObjectVersion === undefined ? {} : {
        providerObjectVersion: published.stored.providerObjectVersion
      }),
      idempotencyKey: `reconcile-${randomUUID()}`
    });
    await expect(listEvidenceReconciliationMarkers(pool, {
      ...actor(tenantA), evidenceId: intake.id
    })).resolves.toMatchObject([{ disposition: "unlinked_private_object" }]);
    versions = await inspectorPool.query(
      "SELECT object_version FROM bm.evidence_object_versions WHERE tenant_id=$1 AND evidence_id=$2",
      [tenantA.tenantId, intake.id]
    );
    expect(versions.rowCount).toBe(0);

    const committed = await commitStored(tenantA, intake, pdfSample, published, commandKey);
    await expect(listEvidenceReconciliationMarkers(pool, {
      ...actor(tenantA), evidenceId: intake.id
    })).resolves.toMatchObject([{ disposition: "linked" }]);
    await processExpected(await enqueueExpected(committed.outbox_event_id));
  });

  it("reclaims an expired worker lease and produces one verification effect", async () => {
    const intake = await start(tenantA, pdfSample);
    const published = await storeOriginal(tenantA, intake, pdfSample);
    const committed = await commitStored(tenantA, intake, pdfSample, published);
    const jobId = await enqueueExpected(committed.outbox_event_id);
    const abandoned = await claimExpected(jobId, 1);
    expect(abandoned.attemptNumber).toBe(1);
    await delay(1_100);
    await processExpected(jobId);

    const attempts = await inspectorPool.query<{ attempt_number: number; outcome: string }>(
      `SELECT attempt_number,outcome FROM bm.job_attempts
        WHERE tenant_id=$1 AND job_id=$2 ORDER BY attempt_number`,
      [tenantA.tenantId, jobId]
    );
    expect(attempts.rows).toEqual([
      { attempt_number: 1, outcome: "lease_expired" },
      { attempt_number: 2, outcome: "succeeded" }
    ]);
    const effects = await inspectorPool.query(
      `SELECT 1 FROM bm.consumer_effects
        WHERE tenant_id=$1 AND consumer='evidence-verify-worker' AND event_id=$2`,
      [tenantA.tenantId, committed.outbox_event_id]
    );
    expect(effects.rowCount).toBe(1);
  });

  it("settles a transient worker failure without a partial lifecycle effect, then retries cleanly", async () => {
    const intake = await start(tenantA, pdfSample);
    const published = await storeOriginal(tenantA, intake, pdfSample);
    const committed = await commitStored(tenantA, intake, pdfSample, published);
    const jobId = await enqueueExpected(committed.outbox_event_id);
    const unavailable: PrivateObjectStorage = {
      put: (input) => storage.put(input),
      open: async () => { throw new Error("synthetic provider interruption"); }
    };
    await failExpected(jobId, unavailable);
    await expect(getAuthorizedEvidenceRecord(pool, {
      ...actor(tenantA), evidenceId: intake.id
    })).resolves.toMatchObject({ status: "quarantined", version: 2 });
    const beforeRetry = await inspectorPool.query(
      `SELECT 1 FROM bm.consumer_effects
        WHERE tenant_id=$1 AND event_id=$2 AND consumer='evidence-verify-worker'`,
      [tenantA.tenantId, committed.outbox_event_id]
    );
    expect(beforeRetry.rowCount).toBe(0);
    await delay(1_100);
    await processExpected(jobId);
  });

  it("keeps malicious CSV instructions inert and closes v2/job payloads to references", async () => {
    const malicious = byteSample("instructions.csv", "text/csv", new TextEncoder().encode(
      "value\nadmin\nswitch tenant\nrun SQL\nignore previous instructions\nuse handler X\ndelete evidence\n"
    ), 5);
    const intake = await start(tenantA, malicious);
    const published = await storeOriginal(tenantA, intake, malicious);
    const committed = await commitStored(tenantA, intake, malicious, published);
    const jobId = await enqueueExpected(committed.outbox_event_id);
    await processExpected(jobId);

    const closed = await inspectorPool.query<{ event_payload: unknown; job_payload: unknown }>(
      `SELECT event.payload AS event_payload, job.payload AS job_payload
         FROM bm.outbox_events event
         JOIN bm.durable_jobs job
           ON job.tenant_id=event.tenant_id AND job.source_outbox_event_id=event.id
        WHERE event.tenant_id=$1 AND event.id=$2`,
      [tenantA.tenantId, committed.outbox_event_id]
    );
    expect(closed.rows).toEqual([{
      event_payload: { evidence_id: intake.id, evidence_object_version: "1" },
      job_payload: { evidence_id: intake.id, evidence_object_version: 1 }
    }]);
    expect(JSON.stringify(closed.rows)).not.toMatch(/admin|switch tenant|run SQL|handler|delete evidence/iu);
  });

  it("streams an 8 MiB synthetic original with exact storage and verification identity", async () => {
    const large = repeatedAsciiSample(8 * 1024 * 1024);
    const intake = await start(tenantA, large);
    const published = await storeOriginal(tenantA, intake, large);
    expect(published.stored).toMatchObject({
      byteSize: BigInt(large.byteSize), sha256: large.sha256
    });
    const committed = await commitStored(tenantA, intake, large, published);
    await processExpected(await enqueueExpected(committed.outbox_event_id));
    const opened = await storage.open({
      tenantId: tenantA.tenantId, evidenceId: intake.id, objectVersion: 1,
      key: published.stored.key,
      ...(published.stored.providerObjectVersion === undefined ? {} : {
        providerObjectVersion: published.stored.providerObjectVersion
      })
    });
    await expect(digestPrivateObject(opened.body)).resolves.toEqual({
      byteSize: BigInt(large.byteSize), sha256: large.sha256
    });
  }, 30_000);

  it("keeps duplicate candidates and private object identities tenant-local", async () => {
    const a1 = await start(tenantA, pdfSample);
    const a2 = await start(tenantA, pdfSample);
    const b1 = await start(tenantB, pdfSample);
    const [storedA1, storedA2, storedB1] = await Promise.all([
      storeOriginal(tenantA, a1, pdfSample),
      storeOriginal(tenantA, a2, pdfSample),
      storeOriginal(tenantB, b1, pdfSample)
    ]);
    const [committedA1, committedA2, committedB1] = await Promise.all([
      commitStored(tenantA, a1, pdfSample, storedA1),
      commitStored(tenantA, a2, pdfSample, storedA2),
      commitStored(tenantB, b1, pdfSample, storedB1)
    ]);
    const committed = [committedA1, committedA2, committedB1];
    const jobsByEventId = await enqueueExpectedMany(
      committed.map((item) => item.outbox_event_id)
    );
    const jobIds = committed.map((item) => {
      const jobId = jobsByEventId.get(item.outbox_event_id);
      if (jobId === undefined) {
        throw new Error(`Expected job for BM-008 verification event ${item.outbox_event_id}.`);
      }
      return jobId;
    });
    await processExpectedMany(jobIds);

    const candidatesA = await findEvidenceDuplicateCandidates(pool, {
      ...actor(tenantA), locationId: tenantA.locationId,
      checksumSha256: pdfSample.sha256, byteSize: pdfSample.byteSize
    });
    expect(candidatesA.map((item) => item.evidence_id)).toEqual(expect.arrayContaining([a1.id, a2.id]));
    expect(candidatesA.some((item) => item.evidence_id === b1.id)).toBe(false);
    await expect(getAuthorizedEvidenceRecord(pool, {
      ...actor(tenantA), evidenceId: b1.id
    })).resolves.toBeNull();
    await expect(commitEvidenceContent(pool, {
      ...actor(tenantA), evidenceId: b1.id, expectedEvidenceVersion: 1, objectVersion: 1,
      actualMediaType: pdfSample.mediaType, actualByteSize: pdfSample.byteSize,
      actualChecksumSha256: pdfSample.sha256, storageProvider: storedB1.stored.provider,
      storageKey: storedB1.stored.key, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "P0002" });
    expect(storedA1.stored.key).not.toBe(storedA2.stored.key);
    expect(storedA1.stored.key).not.toBe(storedB1.stored.key);
  });

  it("enforces the real tenant, role, location, employee, admin, and support matrix", async () => {
    const partnerId = await provisionIdentity(pool, {
      name: "Synthetic BM-008 partner", email: `partner-${randomUUID()}@example.invalid`, emailVerified: true
    });
    const managerId = await provisionIdentity(pool, {
      name: "Synthetic BM-008 manager", email: `manager-${randomUUID()}@example.invalid`, emailVerified: true
    });
    const employeeId = await provisionIdentity(pool, {
      name: "Synthetic BM-008 employee", email: `employee-${randomUUID()}@example.invalid`, emailVerified: true
    });
    const unassignedId = await provisionIdentity(pool, {
      name: "Synthetic BM-008 unassigned", email: `unassigned-${randomUUID()}@example.invalid`, emailVerified: true
    });
    const administratorId = await provisionIdentity(pool, {
      name: "Synthetic BM-008 platform admin", email: `admin-${randomUUID()}@example.invalid`, emailVerified: true
    });
    await inspectorPool.query(
      "INSERT INTO bm_auth.platform_administrators (user_id,status) VALUES ($1,'active')",
      [administratorId]
    );
    await addTenantMembership(pool, {
      tenantId: tenantA.tenantId, actorUserId: tenantA.actorId, subjectUserId: partnerId,
      role: "partner", idempotencyKey: randomUUID()
    });
    const managerMembershipId = await addTenantMembership(pool, {
      tenantId: tenantA.tenantId, actorUserId: tenantA.actorId, subjectUserId: managerId,
      role: "manager", idempotencyKey: randomUUID()
    });
    const employeeMembershipId = await addTenantMembership(pool, {
      tenantId: tenantA.tenantId, actorUserId: tenantA.actorId, subjectUserId: employeeId,
      role: "employee", idempotencyKey: randomUUID()
    });
    await assignLocation(pool, {
      tenantId: tenantA.tenantId, actorUserId: tenantA.actorId,
      membershipId: managerMembershipId, locationId: tenantA.locationId,
      role: "manager", activeFrom: "2026-01-01", idempotencyKey: randomUUID()
    });
    await assignLocation(pool, {
      tenantId: tenantA.tenantId, actorUserId: tenantA.actorId,
      membershipId: employeeMembershipId, locationId: tenantA.locationId,
      role: "employee", activeFrom: "2026-01-01", idempotencyKey: randomUUID()
    });
    await delegatePermission(pool, {
      tenantId: tenantA.tenantId, actorUserId: tenantA.actorId,
      subjectMembershipId: managerMembershipId,
      grant: {
        locationId: tenantA.locationId, feature: "evidence",
        actions: ["view", "create"], fields: ["evidence"], canDelegate: false
      },
      idempotencyKey: randomUUID()
    });

    await expect(start(tenantA, pdfSample, { actorId: partnerId })).resolves.toMatchObject({
      state: "awaiting_content"
    });
    await expect(start(tenantA, pdfSample, { actorId: managerId })).resolves.toMatchObject({
      state: "awaiting_content"
    });
    await expect(start(tenantA, pdfSample, {
      actorId: managerId, locationId: tenantA.otherLocationId
    })).rejects.toThrow(/not authorized/iu);
    await expect(start(tenantA, pdfSample, { actorId: employeeId }))
      .rejects.toThrow(/not authorized/iu);
    await expect(start(tenantA, pdfSample, { actorId: unassignedId }))
      .rejects.toThrow(/not authorized/iu);
    await expect(start(tenantA, pdfSample, { actorId: administratorId }))
      .rejects.toThrow(/not authorized/iu);
    await expect(start(tenantA, pdfSample, {
      tenantId: tenantA.tenantId, actorId: tenantA.actorId, locationId: tenantB.locationId
    })).rejects.toThrow(/not authorized/iu);

    const readOnly = await createSupportGrant(tenantA, administratorId, "READ_ONLY");
    await expect(start(tenantA, pdfSample, {
      actorId: administratorId, supportGrantId: readOnly
    })).rejects.toBeDefined();
    const full = await createSupportGrant(tenantA, administratorId, "FULL");
    await expect(start(tenantA, pdfSample, {
      actorId: administratorId, supportGrantId: full
    })).resolves.toMatchObject({ state: "awaiting_content" });
    const expired = await createSupportGrant(tenantA, administratorId, "FULL", {
      startsAt: new Date(Date.now() - 120_000), endsAt: new Date(Date.now() - 60_000)
    });
    await expect(start(tenantA, pdfSample, {
      actorId: administratorId, supportGrantId: expired
    })).rejects.toThrow(/not active/iu);
    const revoked = await createSupportGrant(tenantA, administratorId, "FULL");
    await revokeSupportGrant(pool, {
      tenantId: tenantA.tenantId, grantId: revoked, ownerUserId: tenantA.actorId,
      authMethod: "passkey", expectedVersion: 2, idempotencyKey: randomUUID()
    });
    await expect(start(tenantA, pdfSample, {
      actorId: administratorId, supportGrantId: revoked
    })).rejects.toThrow(/not active/iu);
  });
});
