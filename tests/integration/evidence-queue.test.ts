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
  provisionTenantPrimaryOwner,
  withEvidenceActorTransaction,
  withTenantTransaction as withRawTenantTransaction,
  withWorkerTransaction,
  type DatabasePool,
  type TenantClient
} from "@bm/database";
import { withPolicyTransaction } from "../../packages/database/src/pool.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (testDatabaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
const testWorkerDatabaseUrl = process.env.TEST_WORKER_DATABASE_URL;
if (testWorkerDatabaseUrl === undefined) throw new Error("TEST_WORKER_DATABASE_URL is required.");
const pool = createDatabasePool(testDatabaseUrl);
const workerPool = createDatabasePool(testWorkerDatabaseUrl);
const shortLockWorkerUrl = new URL(testWorkerDatabaseUrl);
shortLockWorkerUrl.searchParams.set("options", "-c lock_timeout=200ms");
const shortLockWorkerPool = createDatabasePool(shortLockWorkerUrl.toString());

interface Fixture {
  readonly tenantId: string;
  readonly actorId: string;
  readonly membershipId: string;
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
  await pool.query(
    `INSERT INTO bm_auth.users (id, name, email, email_verified, status)
     VALUES ($1, $2, $3, true, 'active')`,
    [fixture.actorId, `Synthetic ${label} owner`, `mg02-${label.toLowerCase()}-${fixture.actorId}@example.invalid`]
  );
  const membershipId = await provisionTenantPrimaryOwner(pool, fixture.tenantId, fixture.actorId);
  return { ...fixture, membershipId };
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
    readonly status?: "clean" | "quarantined" | "rejected";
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
     VALUES ($1, $2, $3, 'pnc_report', 'manual_upload', 'operational', $5,
       1, $4, 'evidence', 1, transaction_timestamp() + interval '3 years')`,
    [fixture.tenantId, evidenceId, locationId, fixture.actorId, input.status ?? "quarantined"]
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

async function insertEvidenceVersion(
  client: TenantClient,
  fixture: Fixture,
  evidenceId: string,
  objectVersion: number,
  storageKey = `tenants/${fixture.tenantId}/evidence/${evidenceId}/versions/${objectVersion}/original`
): Promise<void> {
  await client.query(
    `INSERT INTO bm.evidence_object_versions
      (tenant_id, evidence_id, object_version, original_filename, media_type, byte_size,
       checksum_sha256, storage_provider, storage_key, created_by_actor_id)
     VALUES ($1, $2, $3, 'stable-source.pdf', 'application/pdf', 5, $4,
       'local-test', $5, $6)`,
    [fixture.tenantId, evidenceId, objectVersion, String(objectVersion).padStart(64, "0"),
      storageKey, fixture.actorId]
  );
}

async function createEvidenceBundle(
  fixture: Fixture,
  input: Parameters<typeof insertEvidenceBundle>[2] = {}
): Promise<EvidenceBundle> {
  return withTenantTransaction(pool, fixture.tenantId, (client) => insertEvidenceBundle(client, fixture, input));
}

async function withTenantTransaction<T>(
  selectedPool: DatabasePool,
  tenantId: string,
  callback: (client: TenantClient) => Promise<T>
): Promise<T> {
  const fixture = [tenantA, tenantB].find((candidate) => candidate?.tenantId === tenantId);
  if (selectedPool === pool && fixture !== undefined) {
    return withEvidenceActorTransaction(pool, fixture.actorId, tenantId, callback);
  }
  return withRawTenantTransaction(selectedPool, tenantId, callback);
}

function withWorker<T>(
  fixture: Fixture,
  callback: (client: TenantClient) => Promise<T>
): Promise<T> {
  return withWorkerTransaction(workerPool, fixture.tenantId, "mg02-test-inspect", callback);
}

async function enqueue(bundle: EvidenceBundle, fixture: Fixture): Promise<string> {
  const result = await processOneEvidenceJobEnqueue(workerPool, fixture.tenantId);
  expect(result).toMatchObject({ status: "enqueued", eventId: bundle.eventId });
  if (result.status !== "enqueued") throw new Error("Synthetic evidence job did not enqueue.");
  return result.jobId;
}

async function insertDirectJob(
  fixture: Fixture,
  bundle: EvidenceBundle,
  jobType: string,
  maxAttempts: number,
  payload: unknown = { evidence_id: bundle.evidenceId, evidence_object_version: 1 },
  handlerVersion = 1
): Promise<string> {
  const jobId = randomUUID();
  await withWorkerTransaction(workerPool, fixture.tenantId, "mg02-test-insert", (client) => client.query(
    `INSERT INTO bm.durable_jobs
      (tenant_id, id, location_id, source_outbox_event_id, consumer, dedup_key,
       job_type, handler_version, payload, evidence_id, evidence_object_version, max_attempts)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, 1, $11)`,
    [fixture.tenantId, jobId, fixture.locationId, bundle.eventId, evidenceNoopWorker,
      `direct:${jobId}:v1`, jobType, handlerVersion, JSON.stringify(payload),
      bundle.evidenceId, maxAttempts]
  ));
  return jobId;
}

async function holdEvidenceEffectConflict(
  fixture: Fixture,
  bundle: EvidenceBundle,
  jobId: string
): Promise<() => Promise<void>> {
  const client = await workerPool.connect();
  let released = false;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_worker");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [fixture.tenantId]);
    await client.query("SELECT set_config('app.worker_service', 'mg02-lock-fixture', true)");
    await client.query(
      `INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [fixture.tenantId, evidenceNoopWorker, bundle.eventId,
        JSON.stringify({ fixture_lock: true, job_id: jobId })]
    );
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
    throw error;
  }
  return async () => {
    if (released) return;
    released = true;
    await client.query("ROLLBACK");
    client.release();
  };
}

let tenantA: Fixture;
let tenantB: Fixture;

beforeAll(async () => {
  tenantA = await createFixture("A");
  tenantB = await createFixture("B");
});

afterAll(async () => {
  await Promise.all([pool.end(), workerPool.end(), shortLockWorkerPool.end()]);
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

    const forged = await withPolicyTransaction(
      pool, { actorId: tenantA.actorId, tenantId: tenantB.tenantId },
      (client) => client.query(
        `SELECT evidence_id FROM bm.evidence_object_versions
          WHERE checksum_sha256 = $1 OR evidence_id = $2`, [bundle.checksum, bundle.evidenceId]
      )
    );
    expect(forged.rowCount).toBe(0);
    await expect(withEvidenceActorTransaction(
      pool, tenantA.actorId, tenantB.tenantId,
      (client) => client.query("SELECT id FROM bm.evidence_objects WHERE id = $1", [bundle.evidenceId])
    )).rejects.toThrow(/active tenant membership/iu);

    const administratorId = randomUUID();
    await pool.query(
      `INSERT INTO bm_auth.users (id, name, email, email_verified, status)
       VALUES ($1, 'Synthetic platform administrator', $2, true, 'active')`,
      [administratorId, `mg02-admin-${administratorId}@example.invalid`]
    );
    await pool.query(
      "INSERT INTO bm_auth.platform_administrators (user_id, status) VALUES ($1, 'active')",
      [administratorId]
    );
    const noGrant = await withPolicyTransaction(
      pool, { actorId: administratorId, tenantId: tenantB.tenantId },
      (client) => client.query("SELECT id FROM bm.evidence_objects WHERE id = $1", [bundle.evidenceId])
    );
    expect(noGrant.rowCount).toBe(0);

    const supportGrantId = randomUUID();
    await withPolicyTransaction(pool, { actorId: tenantB.actorId, tenantId: tenantB.tenantId }, (client) => client.query(
      `INSERT INTO bm.support_grants
        (tenant_id, id, administrator_user_id, mode, locations, features, actions, fields,
         starts_at, ends_at, status, requested_by_user_id, approved_by_membership_id, approved_at)
       VALUES ($1, $2, $3, 'READ_ONLY', ARRAY[$4]::uuid[], ARRAY['evidence'], ARRAY['view'], ARRAY['*'],
         statement_timestamp() - interval '1 minute', statement_timestamp() + interval '1 hour',
         'approved', $3, $5, statement_timestamp())`,
      [tenantB.tenantId, supportGrantId, administratorId, tenantB.locationId, tenantB.membershipId]
    ));
    const supportDenied = await withPolicyTransaction(
      pool,
      { actorId: administratorId, tenantId: tenantB.tenantId, supportGrantId },
      (client) => client.query("SELECT id FROM bm.evidence_objects WHERE id = $1", [bundle.evidenceId])
    );
    expect(supportDenied.rowCount).toBe(0);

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

  it("allows only current active business authority for each tenant", async () => {
    const [bundleA, bundleB] = await Promise.all([
      createEvidenceBundle(tenantA, { includeQueue: false }),
      createEvidenceBundle(tenantB, { includeQueue: false })
    ]);
    await expect(withEvidenceActorTransaction(
      pool, tenantA.actorId, tenantA.tenantId,
      (client) => client.query("SELECT id FROM bm.evidence_objects WHERE id = $1", [bundleA.evidenceId])
    )).resolves.toMatchObject({ rowCount: 1 });
    await expect(withEvidenceActorTransaction(
      pool, tenantB.actorId, tenantB.tenantId,
      (client) => client.query("SELECT id FROM bm.evidence_objects WHERE id = $1", [bundleB.evidenceId])
    )).resolves.toMatchObject({ rowCount: 1 });

    const suspendedId = randomUUID();
    const disabledId = randomUUID();
    const nonmemberId = randomUUID();
    await pool.query(
      `INSERT INTO bm_auth.users (id, name, email, email_verified, status) VALUES
       ($1, 'Suspended member', $4, true, 'active'),
       ($2, 'Disabled member', $5, true, 'disabled'),
       ($3, 'Nonmember', $6, true, 'active')`,
      [suspendedId, disabledId, nonmemberId,
        `suspended-${suspendedId}@example.invalid`, `disabled-${disabledId}@example.invalid`,
        `nonmember-${nonmemberId}@example.invalid`]
    );
    await withPolicyTransaction(pool, { actorId: tenantA.actorId, tenantId: tenantA.tenantId }, (client) => client.query(
      `INSERT INTO bm.tenant_memberships
        (tenant_id, id, user_id, role, status, activated_at)
       VALUES ($1, $2, $3, 'employee', 'suspended', statement_timestamp()),
              ($1, $4, $5, 'employee', 'active', statement_timestamp())`,
      [tenantA.tenantId, randomUUID(), suspendedId, randomUUID(), disabledId]
    ));
    for (const actorId of [suspendedId, disabledId, nonmemberId]) {
      const rows = await withPolicyTransaction(
        pool, { actorId, tenantId: tenantA.tenantId },
        (client) => client.query("SELECT id FROM bm.evidence_objects WHERE id = $1", [bundleA.evidenceId])
      );
      expect(rows.rowCount).toBe(0);
    }
  });

  it("rechecks actor status on every statement instead of caching authority", async () => {
    const bundle = await createEvidenceBundle(tenantA, { includeQueue: false });
    try {
      await withEvidenceActorTransaction(pool, tenantA.actorId, tenantA.tenantId, async (client) => {
        expect((await client.query("SELECT id FROM bm.evidence_objects WHERE id = $1", [bundle.evidenceId])).rowCount)
          .toBe(1);
        await pool.query("UPDATE bm_auth.users SET status = 'suspended' WHERE id = $1", [tenantA.actorId]);
        expect((await client.query("SELECT id FROM bm.evidence_objects WHERE id = $1", [bundle.evidenceId])).rowCount)
          .toBe(0);
      });
    } finally {
      await pool.query("UPDATE bm_auth.users SET status = 'active' WHERE id = $1", [tenantA.actorId]);
    }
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
        `UPDATE bm.evidence_objects SET legal_hold = true, version = 2 WHERE id = $1`, [bundle.evidenceId]
      );
    });
    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      `UPDATE bm.evidence_objects SET status = 'rejected' WHERE id = $1`, [bundle.evidenceId]
    ))).rejects.toThrow(/reviewed command/u);
  });

  it("rejects a location association that is not in the evidence tenant", async () => {
    await expect(withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      await insertEvidenceBundle(client, tenantA, { locationId: tenantB.locationId });
    })).rejects.toThrow(/foreign key/u);
  });

  it("binds physical storage identity to the exact tenant, evidence and version", async () => {
    const source = await createEvidenceBundle(tenantA, { includeQueue: false });
    const sourceKey = `tenants/${tenantA.tenantId}/evidence/${source.evidenceId}/versions/1/original`;
    const candidateId = randomUUID();
    await expect(withTenantTransaction(pool, tenantB.tenantId, async (client) => {
      await client.query(
        `INSERT INTO bm.evidence_objects
          (tenant_id, id, location_id, purpose, source_kind, sensitivity, status,
           current_object_version, created_by_actor_id)
         VALUES ($1, $2, $3, 'pnc_report', 'manual_upload', 'operational', 'quarantined', 1, $4)`,
        [tenantB.tenantId, candidateId, tenantB.locationId, tenantB.actorId]
      );
      await insertEvidenceVersion(client, tenantB, candidateId, 1, sourceKey);
    })).rejects.toThrow(/canonical_storage_key|check constraint/u);

    const mismatchedKeys: readonly ((evidenceId: string) => string)[] = [
      (evidenceId: string) => `tenants/${tenantB.tenantId}/evidence/${evidenceId}/versions/2/original`,
      () => `tenants/${tenantB.tenantId}/evidence/${randomUUID()}/versions/1/original`,
      (evidenceId: string) => `tenants/${tenantA.tenantId}/evidence/${evidenceId}/versions/1/original`
    ];
    for (const buildKey of mismatchedKeys) {
      const evidenceId = randomUUID();
      const key = buildKey(evidenceId);
      await expect(withTenantTransaction(pool, tenantB.tenantId, async (client) => {
        await client.query(
          `INSERT INTO bm.evidence_objects
            (tenant_id, id, location_id, purpose, source_kind, sensitivity, status,
             current_object_version, created_by_actor_id)
           VALUES ($1, $2, $3, 'pnc_report', 'manual_upload', 'operational', 'quarantined', 1, $4)`,
          [tenantB.tenantId, evidenceId, tenantB.locationId, tenantB.actorId]
        );
        await insertEvidenceVersion(client, tenantB, evidenceId, 1, key);
      })).rejects.toThrow(/canonical_storage_key|check constraint/u);
    }

    await withWorker(tenantA, async (client) => {
      const uniqueness = await client.query<{ present: boolean }>(
        `SELECT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'evidence_object_versions_physical_identity_unique'
            AND conrelid = 'bm.evidence_object_versions'::regclass
        ) AS present`
      );
      expect(uniqueness.rows[0]?.present).toBe(true);
    });
  });

  it("allows only monotonic same-object evidence heads and immutable lifecycle/history", async () => {
    const bundle = await createEvidenceBundle(tenantA, { includeQueue: false });
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      await insertEvidenceVersion(client, tenantA, bundle.evidenceId, 2);
      await client.query(
        "UPDATE bm.evidence_objects SET current_object_version = 2, version = 2 WHERE id = $1",
        [bundle.evidenceId]
      );
    });
    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      "UPDATE bm.evidence_objects SET current_object_version = 1, version = 3 WHERE id = $1",
      [bundle.evidenceId]
    ))).rejects.toThrow(/cannot move backward/u);

    const foreign = await createEvidenceBundle(tenantA, { includeQueue: false });
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      await insertEvidenceVersion(client, tenantA, foreign.evidenceId, 2);
      await insertEvidenceVersion(client, tenantA, foreign.evidenceId, 3);
      await client.query(
        "UPDATE bm.evidence_objects SET current_object_version = 3, version = 2 WHERE id = $1",
        [foreign.evidenceId]
      );
    });
    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      "UPDATE bm.evidence_objects SET current_object_version = 3, version = 3 WHERE id = $1",
      [bundle.evidenceId]
    ))).rejects.toThrow(/foreign key/u);

    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      "UPDATE bm.evidence_objects SET status = 'clean', version = 3 WHERE id = $1",
      [bundle.evidenceId]
    ))).rejects.toThrow(/reviewed command/u);
    const clean = await createEvidenceBundle(tenantA, { includeQueue: false, status: "clean" });
    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      "UPDATE bm.evidence_objects SET status = 'quarantined', version = 2 WHERE id = $1",
      [clean.evidenceId]
    ))).rejects.toThrow(/reviewed command/u);
    const rejected = await createEvidenceBundle(tenantA, { includeQueue: false, status: "rejected" });
    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      "UPDATE bm.evidence_objects SET status = 'clean', version = 2 WHERE id = $1",
      [rejected.evidenceId]
    ))).rejects.toThrow(/reviewed command/u);
    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      "UPDATE bm.evidence_object_versions SET original_filename = 'changed.pdf' WHERE evidence_id = $1",
      [bundle.evidenceId]
    ))).rejects.toThrow(/permission denied|immutable/u);

    const auditId = randomUUID();
    const outboxId = randomUUID();
    await expect(withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      await client.query(
        "UPDATE bm.evidence_objects SET status = 'clean', version = 3 WHERE id = $1",
        [bundle.evidenceId]
      );
      await client.query(
        `INSERT INTO bm.audit_events
          (tenant_id, id, actor_id, action, record_type, record_id, record_version, details)
         VALUES ($1, $2, $3, 'unsafe_state', 'evidence', $4, 3, '{}'::jsonb)`,
        [tenantA.tenantId, auditId, tenantA.actorId, bundle.evidenceId]
      );
      await client.query(
        `INSERT INTO bm.outbox_events
          (tenant_id, id, aggregate_type, aggregate_id, aggregate_version, event_type, payload)
         VALUES ($1, $2, 'evidence', $3, 3, 'internal.evidence.unsafe.v1', '{}'::jsonb)`,
        [tenantA.tenantId, outboxId, bundle.evidenceId]
      );
    })).rejects.toThrow(/reviewed command/u);
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      expect((await client.query("SELECT id FROM bm.audit_events WHERE id = $1", [auditId])).rowCount).toBe(0);
      expect((await client.query("SELECT id FROM bm.outbox_events WHERE id = $1", [outboxId])).rowCount).toBe(0);
      const head = await client.query<{ current_object_version: number; version: number }>(
        "SELECT current_object_version, version FROM bm.evidence_objects WHERE id = $1", [bundle.evidenceId]
      );
      expect(head.rows[0]).toEqual({ current_object_version: 2, version: 2 });
    });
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
    await withWorker(tenantA, async (client) => {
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
    await expect(processOneEvidenceNoopJob(workerPool, tenantA.tenantId)).resolves.toEqual({ status: "succeeded", jobId });
  });

  it("rolls back authoritative evidence, audit, outbox, and delivery together and creates no job", async () => {
    const ids = { evidence: randomUUID(), event: randomUUID() };
    await expect(withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      const bundle = await insertEvidenceBundle(client, tenantA);
      ids.evidence = bundle.evidenceId;
      ids.event = bundle.eventId;
      throw new Error("Synthetic transaction interruption");
    })).rejects.toThrow("Synthetic transaction interruption");
    await withWorker(tenantA, async (client) => {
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
    expect(await processOneEvidenceJobEnqueue(workerPool, tenantA.tenantId)).toMatchObject({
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
    expect(await processOneEvidenceJobEnqueue(workerPool, tenantA.tenantId)).toMatchObject({
      status: "enqueued", eventId: duplicateEventId, jobId: firstJobId
    });
    await withWorker(tenantA, async (client) => {
      expect((await client.query(
        "SELECT id FROM bm.durable_jobs WHERE evidence_id = $1", [bundle.evidenceId]
      )).rowCount).toBe(1);
      expect((await client.query(
        "SELECT outbox_event_id FROM bm.job_enqueue_receipts WHERE job_id = $1", [firstJobId]
      )).rowCount).toBe(2);
    });
    await expect(processOneEvidenceNoopJob(workerPool, tenantA.tenantId)).resolves.toEqual({
      status: "succeeded", jobId: firstJobId
    });
  });

  it("quarantines unsupported or payload-injected enqueue events without creating arbitrary jobs", async () => {
    const bundle = await createEvidenceBundle(tenantA, {
      eventPayload: { evidence_id: randomUUID(), evidence_object_version: 1, job_type: "shell.execute.v1" }
    });
    const result = await processOneEvidenceJobEnqueue(workerPool, tenantA.tenantId);
    expect(result).toMatchObject({ status: "quarantined", eventId: bundle.eventId });
    await withWorker(tenantA, async (client) => {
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
  it("keeps service execution structurally unavailable to the business runtime", async () => {
    await expect(withWorkerTransaction(
      pool, tenantA.tenantId, "forged-business-worker", async () => undefined
    )).rejects.toThrow(/permission denied to set role/u);
    await expect(withRawTenantTransaction(
      workerPool, tenantA.tenantId, async () => undefined
    )).rejects.toThrow(/permission denied to set role/u);
    const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      `INSERT INTO bm.durable_jobs
        (tenant_id, id, location_id, source_outbox_event_id, consumer, dedup_key,
         job_type, handler_version, payload, evidence_id, evidence_object_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8::jsonb, $9, 1)`,
      [tenantA.tenantId, randomUUID(), tenantA.locationId, bundle.eventId, evidenceNoopWorker,
        `business:${randomUUID()}:v1`, evidenceNoopJobType,
        JSON.stringify({ evidence_id: bundle.evidenceId, evidence_object_version: 1 }), bundle.evidenceId]
    ))).rejects.toThrow(/permission denied/u);
  });

  it.each([
    { handler: "arbitrary" },
    { file_bytes_base64: "YQ==" },
    { bytes: [1, 2, 3] },
    { tenant_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1" },
    { arbitrary: true },
    { oversized: "x".repeat(16_384) }
  ])("rejects malformed known-job payload at direct database insertion %#", async (extra) => {
    const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    await expect(insertDirectJob(
      tenantA, bundle, evidenceNoopJobType, 3,
      { evidence_id: bundle.evidenceId, evidence_object_version: 1, ...extra }
    )).rejects.toThrow(/registered_payload_shape|check constraint/u);
  });

  it.each([null, [], "payload"])("rejects non-object direct known-job payload %#", async (payload) => {
    const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    await expect(insertDirectJob(tenantA, bundle, evidenceNoopJobType, 3, payload))
      .rejects.toThrow(/check constraint/u);
  });

  it("rejects direct durable-job tenant manipulation", async () => {
    const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    const jobId = await insertDirectJob(tenantA, bundle, evidenceNoopJobType, 3);
    await expect(withWorker(tenantA, (client) => client.query(
      "UPDATE bm.durable_jobs SET tenant_id = $2, version = version + 1 WHERE id = $1",
      [jobId, tenantB.tenantId]
    ))).rejects.toThrow(/immutable|row-level security/u);
    const claim = await claimNextDurableJob(
      workerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker-tenant-guard"
    );
    if (claim.status !== "claimed") throw new Error("Expected tenant-guard job claim.");
    await expect(executeClaimedDurableJob(workerPool, claim.claim)).resolves.toEqual({ status: "succeeded", jobId });
  });

  it("uses database time with half-open lease semantics", async () => {
    await withWorker(tenantA, async (client) => {
      const boundary = await client.query<{ before: boolean; equal: boolean; after: boolean }>(
        `WITH authoritative AS (SELECT clock_timestamp() AS database_now)
         SELECT
          database_now < database_now + interval '1 millisecond' AS before,
          database_now < database_now AS equal,
          database_now < database_now - interval '1 millisecond' AS after
         FROM authoritative`
      );
      expect(boundary.rows[0]).toEqual({ before: true, equal: false, after: false });
    });
  });

  it("commits a durable claim and keeps business actor distinct from worker service identity", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle, tenantA);
    const result = await claimNextDurableJob(workerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.claim", 30);
    expect(result.status).toBe("claimed");
    if (result.status !== "claimed") throw new Error("Expected a durable job claim.");
    await withWorker(tenantA, async (client) => {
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
      workerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.other", 30
    )).resolves.toEqual({ status: "idle" });
    await expect(executeClaimedDurableJob(workerPool, result.claim)).resolves.toEqual({ status: "succeeded", jobId });
  });

  it("reclaims an abandoned expired lease, preserves attempt history, and rejects the stale worker", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle, tenantA);
    const first = await claimNextDurableJob(workerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.crashed", 1);
    if (first.status !== "claimed") throw new Error("Expected first claim.");
    await delay(1100);
    const second = await claimNextDurableJob(workerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.recovery", 30);
    if (second.status !== "claimed") throw new Error("Expected recovered claim.");
    expect(second.claim.attemptNumber).toBe(2);
    await expect(executeClaimedDurableJob(workerPool, first.claim)).rejects.toBeInstanceOf(StaleJobLeaseError);
    await expect(executeClaimedDurableJob(workerPool, second.claim)).resolves.toEqual({ status: "succeeded", jobId });
    await withWorker(tenantA, async (client) => {
      const attempts = await client.query<{ attempt_number: number; outcome: string }>(
        "SELECT attempt_number, outcome FROM bm.job_attempts WHERE job_id = $1 ORDER BY attempt_number", [jobId]
      );
      expect(attempts.rows).toEqual([
        { attempt_number: 1, outcome: "lease_expired" },
        { attempt_number: 2, outcome: "succeeded" }
      ]);
    });
  });

  it("rolls back a fixed-handler fault, records retry/backoff, then succeeds once", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle, tenantA);
    const claim = await claimNextDurableJob(
      shortLockWorkerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.retry"
    );
    if (claim.status !== "claimed") throw new Error("Expected retry test claim.");
    const release = await holdEvidenceEffectConflict(tenantA, bundle, jobId);
    try {
      await expect(executeClaimedDurableJob(shortLockWorkerPool, claim.claim)).resolves.toMatchObject({
        status: "retryable", jobId
      });
    } finally { await release(); }
    await withWorker(tenantA, async (client) => {
      const state = await client.query<{
        status: string; attempt_count: number; attempt_outcome: string;
        retry_seconds: number; effects: number;
      }>(
        `SELECT status, attempt_count,
          (SELECT outcome FROM bm.job_attempts WHERE job_id = $1 AND attempt_number = 1) AS attempt_outcome,
          extract(epoch FROM available_at - failed_at)::int AS retry_seconds,
          (SELECT count(*)::int FROM bm.consumer_effects WHERE event_id = $2 AND consumer = $3) AS effects
         FROM bm.durable_jobs WHERE id = $1`, [jobId, bundle.eventId, evidenceNoopWorker]
      );
      expect(state.rows[0]).toEqual({
        status: "retryable", attempt_count: 1, attempt_outcome: "retryable", retry_seconds: 1, effects: 0
      });
    });
    await delay(1100);
    await expect(processOneEvidenceNoopJob(workerPool, tenantA.tenantId, "mg02-worker.retry")).resolves.toEqual({
      status: "succeeded", jobId
    });
    await withWorker(tenantA, async (client) => {
      const final = await client.query<{ status: string; attempt_count: number; effects: number }>(
        `SELECT status, attempt_count,
          (SELECT count(*)::int FROM bm.consumer_effects WHERE event_id = $2 AND consumer = $3) AS effects
         FROM bm.durable_jobs WHERE id = $1`, [jobId, bundle.eventId, evidenceNoopWorker]
      );
      expect(final.rows[0]).toEqual({ status: "succeeded", attempt_count: 2, effects: 1 });
    });
  });

  it("quarantines a fixed-handler fault at max attempts without a partial effect", async () => {
    const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    const jobId = await insertDirectJob(tenantA, bundle, evidenceNoopJobType, 1);
    const claim = await claimNextDurableJob(
      shortLockWorkerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.terminal"
    );
    if (claim.status !== "claimed") throw new Error("Expected terminal test claim.");
    const release = await holdEvidenceEffectConflict(tenantA, bundle, jobId);
    try {
      await expect(executeClaimedDurableJob(shortLockWorkerPool, claim.claim)).resolves.toMatchObject({
        status: "quarantined", jobId
      });
    } finally { await release(); }
    await withWorker(tenantA, async (client) => {
      const state = await client.query<{
        status: string; attempt_outcome: string; failed_at: Date;
        quarantined_at: Date; effects: number;
      }>(
        `SELECT status,
          (SELECT outcome FROM bm.job_attempts WHERE job_id = $1 AND attempt_number = 1) AS attempt_outcome,
          failed_at, quarantined_at,
          (SELECT count(*)::int FROM bm.consumer_effects WHERE event_id = $2 AND consumer = $3) AS effects
         FROM bm.durable_jobs WHERE id = $1`, [jobId, bundle.eventId, evidenceNoopWorker]
      );
      expect(state.rows[0]).toMatchObject({ status: "quarantined", attempt_outcome: "quarantined", effects: 0 });
      expect(state.rows[0]?.failed_at).toBeInstanceOf(Date);
      expect(state.rows[0]?.quarantined_at).toBeInstanceOf(Date);
    });
  });

  it("rejects expiry during the fixed handler and rolls back every authoritative effect", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle, tenantA);
    const claim = await claimNextDurableJob(
      workerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.expiry"
    );
    if (claim.status !== "claimed") throw new Error("Expected expiry test claim.");
    await withWorker(tenantA, async (client) => {
      await client.query(
        `UPDATE bm.durable_jobs
            SET lease_expires_at = clock_timestamp() + interval '500 milliseconds', version = version + 1
          WHERE id = $1`, [jobId]
      );
      await client.query(
        `UPDATE bm.job_attempts
            SET lease_expires_at = (SELECT lease_expires_at FROM bm.durable_jobs WHERE id = $1)
        WHERE job_id = $1 AND outcome = 'running'`, [jobId]
      );
    });
    const release = await holdEvidenceEffectConflict(tenantA, bundle, jobId);
    const releaseAfterExpiry = delay(800).then(release);
    try {
      await expect(executeClaimedDurableJob(workerPool, claim.claim)).rejects.toBeInstanceOf(StaleJobLeaseError);
    } finally { await releaseAfterExpiry; }
    await withWorker(tenantA, async (client) => {
      const state = await client.query<{ status: string; attempt_outcome: string; effects: number }>(
        `SELECT status,
          (SELECT outcome FROM bm.job_attempts WHERE job_id = $1 AND attempt_number = 1) AS attempt_outcome,
          (SELECT count(*)::int FROM bm.consumer_effects WHERE event_id = $2 AND consumer = $3) AS effects
         FROM bm.durable_jobs WHERE id = $1`, [jobId, bundle.eventId, evidenceNoopWorker]
      );
      expect(state.rows[0]).toEqual({ status: "running", attempt_outcome: "running", effects: 0 });
    });
    const recovered = await claimNextDurableJob(
      workerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.expiry-recovery"
    );
    if (recovered.status !== "claimed") throw new Error("Expected expired lease recovery claim.");
    await expect(executeClaimedDurableJob(workerPool, recovered.claim)).resolves.toEqual({
      status: "succeeded", jobId
    });
  });

  it("quarantines an unknown job type through the fixed registry", async () => {
    const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    const jobId = await insertDirectJob(tenantA, bundle, "internal.evidence.unknown.v1", 3);
    const claim = await claimNextDurableJob(workerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.poison");
    if (claim.status !== "claimed") throw new Error("Expected poison test claim.");
    const result = await executeClaimedDurableJob(workerPool, claim.claim);
    expect(result).toEqual({
      status: "quarantined", jobId, error: "Unsupported durable job type or handler version."
    });
  });

  it("preserves tenant ownership so an A-scoped worker cannot claim or inspect B work", async () => {
    const bundle = await createEvidenceBundle(tenantB);
    const jobId = await enqueue(bundle, tenantB);
    await expect(claimNextDurableJob(
      workerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.tenant-a"
    )).resolves.toEqual({ status: "idle" });
    await withWorker(tenantA, async (client) => {
      expect((await client.query("SELECT id FROM bm.durable_jobs WHERE id = $1", [jobId])).rowCount).toBe(0);
      expect((await client.query("SELECT job_id FROM bm.job_attempts WHERE job_id = $1", [jobId])).rowCount).toBe(0);
    });
    await expect(processOneEvidenceNoopJob(workerPool, tenantB.tenantId, "mg02-worker.tenant-b")).resolves.toEqual({
      status: "succeeded", jobId
    });
  });

  it("does not transfer a valid lease token between jobs", async () => {
    const firstBundle = await createEvidenceBundle(tenantA);
    const secondBundle = await createEvidenceBundle(tenantA);
    const firstJobId = await enqueue(firstBundle, tenantA);
    const secondJobId = await enqueue(secondBundle, tenantA);
    const first = await claimNextDurableJob(
      workerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.token-one"
    );
    const second = await claimNextDurableJob(
      workerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.token-two"
    );
    if (first.status !== "claimed" || second.status !== "claimed") throw new Error("Expected two durable claims.");
    await expect(executeClaimedDurableJob(workerPool, {
      ...first.claim, leaseToken: second.claim.leaseToken
    })).rejects.toBeInstanceOf(StaleJobLeaseError);
    await expect(executeClaimedDurableJob(workerPool, first.claim)).resolves.toEqual({
      status: "succeeded", jobId: firstJobId
    });
    await expect(executeClaimedDurableJob(workerPool, second.claim)).resolves.toEqual({
      status: "succeeded", jobId: secondJobId
    });
  });

  it("keeps successful completion durable and rejects a replay of the completed lease", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle, tenantA);
    const claim = await claimNextDurableJob(workerPool, tenantA.tenantId, evidenceNoopWorker, "mg02-worker.success");
    if (claim.status !== "claimed") throw new Error("Expected success test claim.");
    await expect(executeClaimedDurableJob(workerPool, {
      ...claim.claim,
      sourceOutboxEventId: randomUUID()
    })).rejects.toBeInstanceOf(StaleJobLeaseError);
    await expect(executeClaimedDurableJob(workerPool, {
      ...claim.claim,
      jobId: randomUUID()
    })).rejects.toBeInstanceOf(StaleJobLeaseError);
    await expect(executeClaimedDurableJob(workerPool, {
      ...claim.claim,
      leaseToken: randomUUID()
    })).rejects.toBeInstanceOf(StaleJobLeaseError);
    await expect(executeClaimedDurableJob(workerPool, {
      ...claim.claim,
      tenantId: tenantB.tenantId
    })).rejects.toBeInstanceOf(StaleJobLeaseError);
    await expect(executeClaimedDurableJob(workerPool, claim.claim)).resolves.toEqual({ status: "succeeded", jobId });
    await expect(executeClaimedDurableJob(workerPool, claim.claim)).rejects.toBeInstanceOf(StaleJobLeaseError);
    await withWorker(tenantA, async (client) => {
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
    await client.query("SELECT set_config('app.actor_id', $1, true)", [tenantA.actorId]);
    expect((await client.query("SELECT id FROM bm.evidence_objects WHERE id = $1", [bundle.evidenceId])).rowCount).toBe(1);
    await client.query("SELECT set_config('app.worker_service', 'forged-context', true)");
    await client.query("SELECT set_config('app.support_grant_id', $1, true)", [randomUUID()]);
    await client.query(boundary);
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_app");
    const clean = await client.query<{
      tenant_id: string | null; actor_id: string | null;
      worker_service: string | null; support_grant_id: string | null; evidence_count: number;
    }>(
      `SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant_id,
        NULLIF(current_setting('app.actor_id', true), '') AS actor_id,
        NULLIF(current_setting('app.worker_service', true), '') AS worker_service,
        NULLIF(current_setting('app.support_grant_id', true), '') AS support_grant_id,
        (SELECT count(*)::int FROM bm.evidence_objects) AS evidence_count`
    );
    expect(clean.rows[0]).toEqual({
      tenant_id: null, actor_id: null, worker_service: null, support_grant_id: null, evidence_count: 0
    });
    await client.query("ROLLBACK");
  } finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }

  const service = await workerPool.connect();
  try {
    await service.query("BEGIN");
    await service.query("SET LOCAL ROLE bm_worker");
    await service.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA.tenantId]);
    await service.query("SELECT set_config('app.worker_service', 'cleanup-worker', true)");
    expect((await service.query("SELECT id FROM bm.evidence_objects WHERE id = $1", [bundle.evidenceId])).rowCount)
      .toBe(1);
    await service.query(boundary);
    await service.query("BEGIN");
    await service.query("SET LOCAL ROLE bm_worker");
    const clean = await service.query<{
      tenant_id: string | null; actor_id: string | null;
      worker_service: string | null; support_grant_id: string | null; evidence_count: number;
    }>(
      `SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant_id,
        NULLIF(current_setting('app.actor_id', true), '') AS actor_id,
        NULLIF(current_setting('app.worker_service', true), '') AS worker_service,
        NULLIF(current_setting('app.support_grant_id', true), '') AS support_grant_id,
        (SELECT count(*)::int FROM bm.evidence_objects) AS evidence_count`
    );
    expect(clean.rows[0]).toEqual({
      tenant_id: null, actor_id: null, worker_service: null, support_grant_id: null, evidence_count: 0
    });
    await service.query("ROLLBACK");
  } finally { await service.query("ROLLBACK").catch(() => undefined); service.release(); }
}

describe("MG-02 pooled context cleanup", () => {
  it("does not leak evidence/job tenant context after COMMIT", () => proveContextCleanup("COMMIT"));
  it("does not leak evidence/job tenant context after ROLLBACK", () => proveContextCleanup("ROLLBACK"));
});
