import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  StaleJobLeaseError,
  claimNextDurableJob,
  createDatabasePool,
  createTenantFoundation,
  evidenceJobEnqueuer,
  evidenceNoopJobType,
  evidenceNoopWorker,
  evidenceReceivedEventType,
  executeClaimedDurableJob,
  processOneEvidenceJobEnqueue,
  processOneEvidenceNoopJob,
  withTenantTransaction,
  type TenantClient
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (testDatabaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
const pool = createDatabasePool(testDatabaseUrl);

interface Fixture {
  readonly tenantId: string;
  readonly actorId: string;
  readonly legalEntityId: string;
  readonly locationId: string;
}

interface EvidenceBundle {
  readonly evidenceId: string;
  readonly eventId: string;
  readonly auditId: string;
  readonly checksum: string;
}

async function createFixture(label: string): Promise<Fixture> {
  const fixture = {
    tenantId: randomUUID(), actorId: randomUUID(), legalEntityId: randomUUID(), locationId: randomUUID()
  };
  await createTenantFoundation(pool, {
    ...fixture,
    tenantName: `Synthetic MG-02 ${label} tenant`,
    legalEntityName: `Synthetic MG-02 ${label} entity`,
    locationName: `Synthetic MG-02 ${label} location`,
    locationType: "gas_station",
    timezone: "America/New_York",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  return fixture;
}

async function insertEvidenceBundle(
  client: TenantClient,
  fixture: Fixture,
  input: {
    readonly checksum?: string;
    readonly eventType?: string;
    readonly eventPayload?: unknown;
    readonly locationId?: string;
    readonly includeQueue?: boolean;
    readonly includeDelivery?: boolean;
  } = {}
): Promise<EvidenceBundle> {
  const evidenceId = randomUUID();
  const eventId = randomUUID();
  const auditId = randomUUID();
  const checksum = input.checksum ?? "a".repeat(64);
  const locationId = input.locationId ?? fixture.locationId;
  const eventPayload = input.eventPayload ?? {
    evidence_id: evidenceId,
    evidence_object_version: 1
  };
  await client.query(
    `INSERT INTO bm.evidence_objects
      (tenant_id, id, location_id, purpose, source_kind, sensitivity, status,
       current_object_version, created_by_actor_id, retention_record_type, retention_policy_version,
       archive_after)
     VALUES ($1, $2, $3, 'pnc_report', 'manual_upload', 'operational', 'quarantined',
       1, $4, 'evidence', 1, transaction_timestamp() + interval '3 years')`,
    [fixture.tenantId, evidenceId, locationId, fixture.actorId]
  );
  await client.query(
    `INSERT INTO bm.evidence_object_versions
      (tenant_id, evidence_id, object_version, original_filename, media_type, byte_size,
       checksum_sha256, storage_provider, storage_key, created_by_actor_id)
     VALUES ($1, $2, 1, 'synthetic-report.pdf', 'application/pdf', 5, $3,
       'local-test', $4, $5)`,
    [fixture.tenantId, evidenceId, checksum,
      `tenants/${fixture.tenantId}/evidence/${evidenceId}/versions/1/original`, fixture.actorId]
  );
  if (input.includeQueue === false) return { evidenceId, eventId, auditId, checksum };
  await client.query(
    `INSERT INTO bm.audit_events
      (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
     VALUES ($1, $2, $3, $4, 'evidence_metadata_created', 'evidence', $5, 1, $6::jsonb)`,
    [fixture.tenantId, auditId, locationId, fixture.actorId, evidenceId,
      JSON.stringify({ evidence_id: evidenceId, object_version: 1, status: "quarantined" })]
  );
  await client.query(
    `INSERT INTO bm.outbox_events
      (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
       event_type, schema_version, payload)
     VALUES ($1, $2, $3, 'evidence', $4, 1, $5, 1, $6::jsonb)`,
    [fixture.tenantId, eventId, locationId, evidenceId,
      input.eventType ?? evidenceReceivedEventType, JSON.stringify(eventPayload)]
  );
  if (input.includeDelivery !== false) {
    await client.query(
      `INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer)
       VALUES ($1, $2, $3)`,
      [fixture.tenantId, eventId, evidenceJobEnqueuer]
    );
  }
  return { evidenceId, eventId, auditId, checksum };
}

async function createEvidenceBundle(
  fixture: Fixture,
  input: Parameters<typeof insertEvidenceBundle>[2] = {}
): Promise<EvidenceBundle> {
  return withTenantTransaction(pool, fixture.tenantId, (client) => insertEvidenceBundle(client, fixture, input));
}

async function enqueue(bundle: EvidenceBundle, fixture: Fixture): Promise<string> {
  const result = await processOneEvidenceJobEnqueue(pool, fixture.tenantId);
  expect(result).toMatchObject({ status: "enqueued", eventId: bundle.eventId });
  if (result.status !== "enqueued") throw new Error("Synthetic evidence job did not enqueue.");
  return result.jobId;
}

async function insertDirectJob(
  fixture: Fixture,
  bundle: EvidenceBundle,
  jobType: string,
  maxAttempts: number
): Promise<string> {
  const jobId = randomUUID();
  await withTenantTransaction(pool, fixture.tenantId, (client) => client.query(
    `INSERT INTO bm.durable_jobs
      (tenant_id, id, location_id, source_outbox_event_id, consumer, dedup_key,
       job_type, handler_version, payload, evidence_id, evidence_object_version, max_attempts)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8::jsonb, $9, 1, $10)`,
    [fixture.tenantId, jobId, fixture.locationId, bundle.eventId, evidenceNoopWorker,
      `direct:${jobId}:v1`, jobType,
      JSON.stringify({ evidence_id: bundle.evidenceId, evidence_object_version: 1 }),
      bundle.evidenceId, maxAttempts]
  ));
  return jobId;
}

let tenantA: Fixture;
let tenantB: Fixture;

beforeAll(async () => {
  tenantA = await createFixture("A");
  tenantB = await createFixture("B");
});

afterAll(async () => {
  await pool.end();
});

describe("MG-02 evidence metadata foundation", () => {
  it("uses FORCE RLS on every new tenant table and keeps the runtime non-owner/non-BYPASSRLS", async () => {
    const role = await pool.query<{
      rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean; rolbypassrls: boolean;
    }>("SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname = 'bm_app'");
    expect(role.rows[0]).toEqual({ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false });
    const tables = await pool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
        WHERE pg_namespace.nspname = 'bm' AND relname = ANY($1::text[]) ORDER BY relname`,
      [["durable_jobs", "evidence_object_versions", "evidence_objects", "job_attempts", "job_enqueue_receipts"]]
    );
    expect(tables.rows.map((row) => row.relname)).toEqual([
      "durable_jobs", "evidence_object_versions", "evidence_objects", "job_attempts", "job_enqueue_receipts"
    ]);
    expect(tables.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true);
  });

  it("blocks cross-tenant evidence reads, checksum probes, and support-context shortcuts", async () => {
    const bundle = await createEvidenceBundle(tenantB, { checksum: "b".repeat(64), includeQueue: false });
    const ordinary = await withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      `SELECT evidence_id FROM bm.evidence_object_versions
        WHERE checksum_sha256 = $1 OR evidence_id = $2`, [bundle.checksum, bundle.evidenceId]
    ));
    expect(ordinary.rowCount).toBe(0);
    const support = await pool.connect();
    try {
      await support.query("BEGIN");
      await support.query("SET LOCAL ROLE bm_app");
      await support.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB.tenantId]);
      await support.query("SELECT set_config('app.support_grant_id', $1, true)", [randomUUID()]);
      expect((await support.query("SELECT id FROM bm.evidence_objects WHERE id = $1", [bundle.evidenceId])).rowCount).toBe(0);
      await support.query("ROLLBACK");
    } finally { await support.query("ROLLBACK").catch(() => undefined); support.release(); }
  });

  it("fails closed when tenant context is missing", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE bm_app");
      expect((await client.query("SELECT id FROM bm.evidence_objects")).rowCount).toBe(0);
      await expect(client.query(
        `INSERT INTO bm.evidence_objects
          (tenant_id, id, purpose, source_kind, sensitivity, created_by_actor_id)
         VALUES ($1, $2, 'pnc_report', 'manual_upload', 'unknown', $3)`,
        [tenantA.tenantId, randomUUID(), tenantA.actorId]
      )).rejects.toThrow(/row-level security/u);
    } finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
  });

  it("validates canonical checksum, byte size, content type, filename, and storage key metadata", async () => {
    for (const mutation of [
      { column: "checksum_sha256", value: "A".repeat(64) },
      { column: "byte_size", value: "0" },
      { column: "media_type", value: "text/html" },
      { column: "original_filename", value: "../report.pdf" },
      { column: "storage_key", value: "tenants/../escape" }
    ]) {
      await expect(withTenantTransaction(pool, tenantA.tenantId, async (client) => {
        const evidenceId = randomUUID();
        await client.query(
          `INSERT INTO bm.evidence_objects
            (tenant_id, id, location_id, purpose, source_kind, sensitivity, created_by_actor_id)
           VALUES ($1, $2, $3, 'pnc_report', 'manual_upload', 'unknown', $4)`,
          [tenantA.tenantId, evidenceId, tenantA.locationId, tenantA.actorId]
        );
        const values: Record<string, unknown> = {
          checksum_sha256: "c".repeat(64), byte_size: "5", media_type: "application/pdf",
          original_filename: "report.pdf",
          storage_key: `tenants/${tenantA.tenantId}/evidence/${evidenceId}/versions/1/original`
        };
        values[mutation.column] = mutation.value;
        await client.query(
          `INSERT INTO bm.evidence_object_versions
            (tenant_id, evidence_id, object_version, original_filename, media_type, byte_size,
             checksum_sha256, storage_provider, storage_key, created_by_actor_id)
           VALUES ($1, $2, 1, $3, $4, $5, $6, 'local-test', $7, $8)`,
          [tenantA.tenantId, evidenceId, values.original_filename, values.media_type, values.byte_size,
            values.checksum_sha256, values.storage_key, tenantA.actorId]
        );
      })).rejects.toThrow(/check constraint/u);
    }
  });

  it("allows separate logical evidence for the same bytes without cross-tenant deduplication", async () => {
    const checksum = "d".repeat(64);
    const [a1, a2, b1] = await Promise.all([
      createEvidenceBundle(tenantA, { checksum, includeQueue: false }),
      createEvidenceBundle(tenantA, { checksum, includeQueue: false }),
      createEvidenceBundle(tenantB, { checksum, includeQueue: false })
    ]);
    const visibleA = await withTenantTransaction(pool, tenantA.tenantId, (client) => client.query<{ evidence_id: string }>(
      "SELECT evidence_id FROM bm.evidence_object_versions WHERE checksum_sha256 = $1 ORDER BY evidence_id", [checksum]
    ));
    const visibleB = await withTenantTransaction(pool, tenantB.tenantId, (client) => client.query<{ evidence_id: string }>(
      "SELECT evidence_id FROM bm.evidence_object_versions WHERE checksum_sha256 = $1", [checksum]
    ));
    expect(visibleA.rows.map((row) => row.evidence_id).sort()).toEqual([a1.evidenceId, a2.evidenceId].sort());
    expect(visibleB.rows).toEqual([{ evidence_id: b1.evidenceId }]);
  });

  it("persists quarantine and archive metadata while enforcing optimistic version advancement", async () => {
    const bundle = await createEvidenceBundle(tenantA, { includeQueue: false });
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      const row = await client.query<{
        status: string; version: number; retention_record_type: string; retention_policy_version: number;
        archived_at: Date | null; legal_hold: boolean;
      }>(
        `SELECT status, version, retention_record_type, retention_policy_version, archived_at, legal_hold
           FROM bm.evidence_objects WHERE id = $1`, [bundle.evidenceId]
      );
      expect(row.rows[0]).toMatchObject({
        status: "quarantined", version: 1, retention_record_type: "evidence",
        retention_policy_version: 1, archived_at: null, legal_hold: false
      });
      await client.query(
        `UPDATE bm.evidence_objects SET status = 'clean', version = 2 WHERE id = $1`, [bundle.evidenceId]
      );
    });
    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      `UPDATE bm.evidence_objects SET status = 'rejected' WHERE id = $1`, [bundle.evidenceId]
    ))).rejects.toThrow(/advance version/u);
  });

  it("rejects a location association that is not in the evidence tenant", async () => {
    await expect(withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      await insertEvidenceBundle(client, tenantA, { locationId: tenantB.locationId });
    })).rejects.toThrow(/foreign key/u);
  });

  it("installs only the justified tenant/checksum, tenant/location, availability, lease, and evidence-job indexes", async () => {
    const names = (await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'bm' AND indexname = ANY($1::text[]) ORDER BY indexname`,
      [["durable_jobs_available_idx", "durable_jobs_evidence_idx", "durable_jobs_expired_lease_idx",
        "evidence_object_versions_checksum_idx", "evidence_objects_location_created_idx"]]
    )).rows.map((row) => row.indexname);
    expect(names).toEqual([
      "durable_jobs_available_idx", "durable_jobs_evidence_idx", "durable_jobs_expired_lease_idx",
      "evidence_object_versions_checksum_idx", "evidence_objects_location_created_idx"
    ]);
  });
});

describe("MG-02 outbox to durable job linkage", () => {
  it("commits evidence, audit, outbox, delivery, enqueue receipt, and job without binary audit payloads", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle, tenantA);
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      const state = await client.query<{
        evidence: number; audit: number; outbox: number; delivery_status: string;
        jobs: number; receipts: number; effects: number; audit_details: unknown;
      }>(
        `SELECT
          (SELECT count(*)::int FROM bm.evidence_objects WHERE id = $1) AS evidence,
          (SELECT count(*)::int FROM bm.audit_events WHERE id = $2) AS audit,
          (SELECT count(*)::int FROM bm.outbox_events WHERE id = $3) AS outbox,
          (SELECT status FROM bm.outbox_deliveries WHERE event_id = $3 AND consumer = $4) AS delivery_status,
          (SELECT count(*)::int FROM bm.durable_jobs WHERE id = $5) AS jobs,
          (SELECT count(*)::int FROM bm.job_enqueue_receipts WHERE outbox_event_id = $3 AND job_id = $5) AS receipts,
          (SELECT count(*)::int FROM bm.consumer_effects WHERE event_id = $3 AND consumer = $4) AS effects,
          (SELECT details FROM bm.audit_events WHERE id = $2) AS audit_details`,
        [bundle.evidenceId, bundle.auditId, bundle.eventId, evidenceJobEnqueuer, jobId]
      );
      expect(state.rows[0]).toMatchObject({
        evidence: 1, audit: 1, outbox: 1, delivery_status: "processed", jobs: 1, receipts: 1, effects: 1
      });
      expect(JSON.stringify(state.rows[0]?.audit_details)).not.toContain("synthetic-report.pdf");
    });
    await expect(processOneEvidenceNoopJob(pool, tenantA.tenantId)).resolves.toEqual({ status: "succeeded", jobId });
  });

  it("rolls back authoritative evidence, audit, outbox, and delivery together and creates no job", async () => {
    const ids = { evidence: randomUUID(), event: randomUUID() };
    await expect(withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      const bundle = await insertEvidenceBundle(client, tenantA);
      ids.evidence = bundle.evidenceId;
      ids.event = bundle.eventId;
      throw new Error("Synthetic transaction interruption");
    })).rejects.toThrow("Synthetic transaction interruption");
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      const row = await client.query<{ evidence: number; outbox: number; delivery: number; jobs: number }>(
        `SELECT
          (SELECT count(*)::int FROM bm.evidence_objects WHERE id = $1) AS evidence,
          (SELECT count(*)::int FROM bm.outbox_events WHERE id = $2) AS outbox,
          (SELECT count(*)::int FROM bm.outbox_deliveries WHERE event_id = $2) AS delivery,
          (SELECT count(*)::int FROM bm.durable_jobs WHERE source_outbox_event_id = $2) AS jobs`,
        [ids.evidence, ids.event]
      );
      expect(row.rows[0]).toEqual({ evidence: 0, outbox: 0, delivery: 0, jobs: 0 });
    });
  });

  it("maps replayed delivery and duplicate outbox events to one controlled job", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const firstJobId = await enqueue(bundle, tenantA);
    await withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      `UPDATE bm.outbox_deliveries
          SET status = 'retryable', processed_at = NULL, available_at = transaction_timestamp()
        WHERE event_id = $1 AND consumer = $2`, [bundle.eventId, evidenceJobEnqueuer]
    ));
    expect(await processOneEvidenceJobEnqueue(pool, tenantA.tenantId)).toMatchObject({
      status: "enqueued", eventId: bundle.eventId, jobId: firstJobId
    });

    const duplicateEventId = randomUUID();
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      await client.query(
        `INSERT INTO bm.outbox_events
          (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
           event_type, schema_version, payload)
         VALUES ($1, $2, $3, 'evidence', $4, 2, $5, 1, $6::jsonb)`,
        [tenantA.tenantId, duplicateEventId, tenantA.locationId, bundle.evidenceId,
          evidenceReceivedEventType,
          JSON.stringify({ evidence_id: bundle.evidenceId, evidence_object_version: 1 })]
      );
      await client.query(
        "INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer) VALUES ($1, $2, $3)",
        [tenantA.tenantId, duplicateEventId, evidenceJobEnqueuer]
      );
    });
    expect(await processOneEvidenceJobEnqueue(pool, tenantA.tenantId)).toMatchObject({
      status: "enqueued", eventId: duplicateEventId, jobId: firstJobId
    });
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      expect((await client.query(
        "SELECT id FROM bm.durable_jobs WHERE evidence_id = $1", [bundle.evidenceId]
      )).rowCount).toBe(1);
      expect((await client.query(
        "SELECT outbox_event_id FROM bm.job_enqueue_receipts WHERE job_id = $1", [firstJobId]
      )).rowCount).toBe(2);
    });
    await expect(processOneEvidenceNoopJob(pool, tenantA.tenantId)).resolves.toEqual({
      status: "succeeded", jobId: firstJobId
    });
  });

  it("quarantines unsupported or payload-injected enqueue events without creating arbitrary jobs", async () => {
    const bundle = await createEvidenceBundle(tenantA, {
      eventPayload: { evidence_id: randomUUID(), evidence_object_version: 1, job_type: "shell.execute.v1" }
    });
    const result = await processOneEvidenceJobEnqueue(pool, tenantA.tenantId);
    expect(result).toMatchObject({ status: "quarantined", eventId: bundle.eventId });
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      const delivery = await client.query<{ status: string; attempt_count: number }>(
        "SELECT status, attempt_count FROM bm.outbox_deliveries WHERE event_id = $1", [bundle.eventId]
      );
      expect(delivery.rows[0]).toEqual({ status: "quarantined", attempt_count: 1 });
      expect((await client.query(
        "SELECT id FROM bm.durable_jobs WHERE source_outbox_event_id = $1", [bundle.eventId]
      )).rowCount).toBe(0);
    });
  });
});

describe("MG-02 durable job claims, retries, and tenancy", () => {
  it("commits a durable claim and keeps business actor distinct from worker service identity", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle, tenantA);
    const result = await claimNextDurableJob(pool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.claim", 30);
    expect(result.status).toBe("claimed");
    if (result.status !== "claimed") throw new Error("Expected a durable job claim.");
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      const job = await client.query<{ status: string; attempt_count: number; claimed_by_service: string }>(
        "SELECT status, attempt_count, claimed_by_service FROM bm.durable_jobs WHERE id = $1", [jobId]
      );
      expect(job.rows[0]).toEqual({ status: "running", attempt_count: 1, claimed_by_service: "mg02-worker.claim" });
      expect(job.rows[0]?.claimed_by_service).not.toBe(tenantA.actorId);
      expect((await client.query(
        "SELECT attempt_number FROM bm.job_attempts WHERE job_id = $1 AND outcome = 'running'", [jobId]
      )).rowCount).toBe(1);
    });
    await expect(claimNextDurableJob(
      pool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.other", 30
    )).resolves.toEqual({ status: "idle" });
    await expect(executeClaimedDurableJob(pool, result.claim)).resolves.toEqual({ status: "succeeded", jobId });
  });

  it("reclaims an abandoned expired lease, preserves attempt history, and rejects the stale worker", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle, tenantA);
    const first = await claimNextDurableJob(pool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.crashed", 1);
    if (first.status !== "claimed") throw new Error("Expected first claim.");
    await delay(1100);
    const second = await claimNextDurableJob(pool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.recovery", 30);
    if (second.status !== "claimed") throw new Error("Expected recovered claim.");
    expect(second.claim.attemptNumber).toBe(2);
    await expect(executeClaimedDurableJob(pool, first.claim)).rejects.toBeInstanceOf(StaleJobLeaseError);
    await expect(executeClaimedDurableJob(pool, second.claim)).resolves.toEqual({ status: "succeeded", jobId });
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      const attempts = await client.query<{ attempt_number: number; outcome: string }>(
        "SELECT attempt_number, outcome FROM bm.job_attempts WHERE job_id = $1 ORDER BY attempt_number", [jobId]
      );
      expect(attempts.rows).toEqual([
        { attempt_number: 1, outcome: "lease_expired" },
        { attempt_number: 2, outcome: "succeeded" }
      ]);
    });
  });

  it("rolls back partial handler effects, records a retry durably, then succeeds once", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle, tenantA);
    const partialKey = `mg02-partial-${jobId}`;
    const failed = await processOneEvidenceNoopJob(pool, tenantA.tenantId, "mg02-worker.retry", async (client) => {
      await client.query(
        "INSERT INTO bm.tenant_settings (tenant_id, key, value) VALUES ($1, $2, '{}'::jsonb)",
        [tenantA.tenantId, partialKey]
      );
      throw new Error("Synthetic retryable failure\nwith control text");
    });
    expect(failed).toMatchObject({ status: "retryable", jobId, error: "Synthetic retryable failure with control text" });
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      expect((await client.query("SELECT key FROM bm.tenant_settings WHERE key = $1", [partialKey])).rowCount).toBe(0);
      const job = await client.query<{ status: string; attempt_count: number; last_error_code: string }>(
        "SELECT status, attempt_count, last_error_code FROM bm.durable_jobs WHERE id = $1", [jobId]
      );
      expect(job.rows[0]).toEqual({ status: "retryable", attempt_count: 1, last_error_code: "HANDLER_FAILED" });
    });
    await delay(1100);
    await expect(processOneEvidenceNoopJob(pool, tenantA.tenantId, "mg02-worker.retry")).resolves.toEqual({
      status: "succeeded", jobId
    });
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      const state = await client.query<{ status: string; attempt_count: number; effects: number }>(
        `SELECT status, attempt_count,
          (SELECT count(*)::int FROM bm.consumer_effects WHERE event_id = $2 AND consumer = $3) AS effects
         FROM bm.durable_jobs WHERE id = $1`, [jobId, bundle.eventId, evidenceNoopWorker]
      );
      expect(state.rows[0]).toEqual({ status: "succeeded", attempt_count: 2, effects: 1 });
    });
  });

  it("distinguishes terminal quarantined failure from retryable failure", async () => {
    const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    const jobId = await insertDirectJob(tenantA, bundle, evidenceNoopJobType, 1);
    const claim = await claimNextDurableJob(pool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.terminal");
    if (claim.status !== "claimed") throw new Error("Expected terminal test claim.");
    const result = await executeClaimedDurableJob(pool, claim.claim, async () => {
      throw new Error("Synthetic terminal failure");
    });
    expect(result).toEqual({ status: "quarantined", jobId, error: "Synthetic terminal failure" });
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      const job = await client.query<{
        status: string; attempt_count: number; failed_at: Date; quarantined_at: Date;
      }>("SELECT status, attempt_count, failed_at, quarantined_at FROM bm.durable_jobs WHERE id = $1", [jobId]);
      expect(job.rows[0]).toMatchObject({ status: "quarantined", attempt_count: 1 });
      expect(job.rows[0]?.failed_at).toBeInstanceOf(Date);
      expect(job.rows[0]?.quarantined_at).toBeInstanceOf(Date);
    });
  });

  it("quarantines an unknown job type without invoking an arbitrary handler", async () => {
    const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    const jobId = await insertDirectJob(tenantA, bundle, "internal.evidence.unknown.v1", 3);
    const claim = await claimNextDurableJob(pool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.poison");
    if (claim.status !== "claimed") throw new Error("Expected poison test claim.");
    let called = false;
    const result = await executeClaimedDurableJob(pool, claim.claim, async () => { called = true; });
    expect(called).toBe(false);
    expect(result).toEqual({
      status: "quarantined", jobId, error: "Unsupported durable job type or handler version."
    });
  });

  it("preserves tenant ownership so an A-scoped worker cannot claim or inspect B work", async () => {
    const bundle = await createEvidenceBundle(tenantB);
    const jobId = await enqueue(bundle, tenantB);
    await expect(claimNextDurableJob(
      pool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.tenant-a"
    )).resolves.toEqual({ status: "idle" });
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      expect((await client.query("SELECT id FROM bm.durable_jobs WHERE id = $1", [jobId])).rowCount).toBe(0);
      expect((await client.query("SELECT job_id FROM bm.job_attempts WHERE job_id = $1", [jobId])).rowCount).toBe(0);
    });
    await expect(processOneEvidenceNoopJob(pool, tenantB.tenantId, "mg02-worker.tenant-b")).resolves.toEqual({
      status: "succeeded", jobId
    });
  });

  it("keeps successful completion durable and rejects a replay of the completed lease", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle, tenantA);
    const claim = await claimNextDurableJob(pool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.success");
    if (claim.status !== "claimed") throw new Error("Expected success test claim.");
    await expect(executeClaimedDurableJob(pool, {
      ...claim.claim,
      sourceOutboxEventId: randomUUID()
    })).rejects.toBeInstanceOf(StaleJobLeaseError);
    await expect(executeClaimedDurableJob(pool, claim.claim)).resolves.toEqual({ status: "succeeded", jobId });
    await expect(executeClaimedDurableJob(pool, claim.claim)).rejects.toBeInstanceOf(StaleJobLeaseError);
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      const row = await client.query<{ status: string; succeeded_at: Date; effect_count: number }>(
        `SELECT status, succeeded_at,
          (SELECT count(*)::int FROM bm.consumer_effects WHERE event_id = $2 AND consumer = $3) AS effect_count
         FROM bm.durable_jobs WHERE id = $1`, [jobId, bundle.eventId, evidenceNoopWorker]
      );
      expect(row.rows[0]).toMatchObject({ status: "succeeded", effect_count: 1 });
      expect(row.rows[0]?.succeeded_at).toBeInstanceOf(Date);
    });
  });
});

async function proveContextCleanup(boundary: "COMMIT" | "ROLLBACK"): Promise<void> {
  const bundle = await createEvidenceBundle(tenantA, { includeQueue: false });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_app");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA.tenantId]);
    expect((await client.query("SELECT id FROM bm.evidence_objects WHERE id = $1", [bundle.evidenceId])).rowCount).toBe(1);
    await client.query(boundary);
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_app");
    const clean = await client.query<{ tenant_id: string | null; evidence_count: number; job_count: number }>(
      `SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant_id,
        (SELECT count(*)::int FROM bm.evidence_objects) AS evidence_count,
        (SELECT count(*)::int FROM bm.durable_jobs) AS job_count`
    );
    expect(clean.rows[0]).toEqual({ tenant_id: null, evidence_count: 0, job_count: 0 });
    await client.query("ROLLBACK");
  } finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
}

describe("MG-02 pooled context cleanup", () => {
  it("does not leak evidence/job tenant context after COMMIT", () => proveContextCleanup("COMMIT"));
  it("does not leak evidence/job tenant context after ROLLBACK", () => proveContextCleanup("ROLLBACK"));
});
