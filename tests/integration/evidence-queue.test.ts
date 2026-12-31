import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  StaleJobLeaseError,
  claimNextDurableJob,
  createDatabasePool,
  createTenantFoundation,
  evidenceJobEnqueuer,
  evidenceNoopJobType,
  evidenceNoopWorker,
  evidenceReceivedEventType,
  executeClaimedDurableJob, readWorkerUnresolvedFailures,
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
const testMigrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (testMigrationDatabaseUrl === undefined) throw new Error("TEST_MIGRATION_DATABASE_URL is required.");
const pool = createDatabasePool(testDatabaseUrl);
const workerPool = createDatabasePool(testWorkerDatabaseUrl);
const inspectorPool = createDatabasePool(testMigrationDatabaseUrl);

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
  return withInspector(fixture, (client) => insertEvidenceBundle(client, fixture, input));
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
  callback: (client: TenantClient) => Promise<T>
): Promise<T> {
  return withWorkerTransaction(workerPool, callback);
}

async function withInspector<T>(
  fixture: Fixture,
  callback: (client: TenantClient) => Promise<T>
): Promise<T> {
  const client = await inspectorPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [fixture.tenantId]);
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function enqueue(bundle: EvidenceBundle): Promise<string> {
  for (let index = 0; index < 250; index += 1) {
    const result = await processOneEvidenceJobEnqueue(workerPool);
    if (result.status === "idle") break;
    if (result.eventId === bundle.eventId && result.status === "enqueued") return result.jobId;
  }
  throw new Error("Synthetic evidence job did not enqueue.");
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
  await withInspector(fixture, (client) => client.query(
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

let tenantA: Fixture;
let tenantB: Fixture;

beforeAll(async () => {
  tenantA = await createFixture("A");
  tenantB = await createFixture("B");
});

afterAll(async () => {
  await Promise.all([pool.end(), workerPool.end(), inspectorPool.end()]);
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
    await inspectorPool.query(
      `INSERT INTO bm.support_grants
        (tenant_id, id, administrator_user_id, mode, locations, features, actions, fields,
         starts_at, ends_at, status, requested_by_user_id, approved_by_membership_id, approved_at,
         record_types,public_actions,public_fields,scope_contract_version)
       VALUES ($1, $2, $3, 'READ_ONLY', ARRAY[$4]::uuid[], ARRAY['evidence'], ARRAY['view'], ARRAY['evidence'],
         statement_timestamp() - interval '1 minute', statement_timestamp() + interval '1 hour',
         'approved', $3, $5, statement_timestamp(),ARRAY['evidence'],ARRAY['view'],ARRAY['evidence'],1)`,
      [tenantB.tenantId, supportGrantId, administratorId, tenantB.locationId, tenantB.membershipId]
    );
    const supportScoped = await withPolicyTransaction(
      pool,
      { actorId: administratorId, tenantId: tenantB.tenantId, supportGrantId },
      (client) => client.query("SELECT id FROM bm.evidence_objects WHERE id = $1", [bundle.evidenceId])
    );
    expect(supportScoped.rowCount).toBe(1);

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
      )).rejects.toThrow(/row-level security|permission denied/u);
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
      await expect(withInspector(tenantA, async (client) => {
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
    });
    await withInspector(tenantA, (client) => client.query(
      `UPDATE bm.evidence_objects SET legal_hold = true, version = 2 WHERE id = $1`, [bundle.evidenceId]
    ));
    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      `UPDATE bm.evidence_objects SET status = 'rejected' WHERE id = $1`, [bundle.evidenceId]
    ))).rejects.toThrow(/permission denied|reviewed command/u);
  });

  it("rejects a location association that is not in the evidence tenant", async () => {
    await expect(withInspector(tenantA, async (client) => {
      await insertEvidenceBundle(client, tenantA, { locationId: tenantB.locationId });
    })).rejects.toThrow(/foreign key/u);
  });

  it("binds physical storage identity to the exact tenant, evidence and version", async () => {
    const source = await createEvidenceBundle(tenantA, { includeQueue: false });
    const sourceKey = `tenants/${tenantA.tenantId}/evidence/${source.evidenceId}/versions/1/original`;
    const candidateId = randomUUID();
    await expect(withInspector(tenantB, async (client) => {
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
      await expect(withInspector(tenantB, async (client) => {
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

    await withInspector(tenantA, async (client) => {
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
    await withInspector(tenantA, async (client) => {
      await insertEvidenceVersion(client, tenantA, bundle.evidenceId, 2);
    });
    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      "UPDATE bm.evidence_objects SET current_object_version = 2, version = 2 WHERE id = $1",
      [bundle.evidenceId]
    ))).rejects.toThrow(/permission denied|reviewed command/u);
    await expect(withInspector(tenantA, (client) => client.query(
      "UPDATE bm.evidence_objects SET current_object_version = 2, version = 2 WHERE id = $1",
      [bundle.evidenceId]
    ))).rejects.toThrow(/reviewed command/u);

    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      "UPDATE bm.evidence_objects SET status = 'clean', version = 3 WHERE id = $1",
      [bundle.evidenceId]
    ))).rejects.toThrow(/permission denied|reviewed command/u);
    const clean = await createEvidenceBundle(tenantA, { includeQueue: false, status: "clean" });
    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      "UPDATE bm.evidence_objects SET status = 'quarantined', version = 2 WHERE id = $1",
      [clean.evidenceId]
    ))).rejects.toThrow(/permission denied|reviewed command/u);
    const rejected = await createEvidenceBundle(tenantA, { includeQueue: false, status: "rejected" });
    await expect(withTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      "UPDATE bm.evidence_objects SET status = 'clean', version = 2 WHERE id = $1",
      [rejected.evidenceId]
    ))).rejects.toThrow(/permission denied|reviewed command/u);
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
    })).rejects.toThrow(/permission denied|reviewed command/u);
    await withTenantTransaction(pool, tenantA.tenantId, async (client) => {
      expect((await client.query("SELECT id FROM bm.audit_events WHERE id = $1", [auditId])).rowCount).toBe(0);
      expect((await client.query("SELECT id FROM bm.outbox_events WHERE id = $1", [outboxId])).rowCount).toBe(0);
      const head = await client.query<{ current_object_version: number; version: number }>(
        "SELECT current_object_version, version FROM bm.evidence_objects WHERE id = $1", [bundle.evidenceId]
      );
      expect(head.rows[0]).toEqual({ current_object_version: 1, version: 1 });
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

async function drainEvidenceWork(): Promise<void> {
  for (let index = 0; index < 500; index += 1) {
    if ((await processOneEvidenceJobEnqueue(workerPool)).status === "idle") break;
  }
  for (let index = 0; index < 500; index += 1) {
    if ((await processOneEvidenceNoopJob(workerPool)).status === "idle") break;
  }
}

async function claimExpected(leaseDurationSeconds = 30) {
  const result = await claimNextDurableJob(workerPool, leaseDurationSeconds);
  if (result.status !== "claimed") throw new Error("Expected a durable job claim.");
  return result.claim;
}

describe("MG-02 R3 database-owned worker capabilities", () => {
  beforeEach(drainEvidenceWork);

  it("has exact forced-RLS policies, zero worker table ACLs, and hardened fixed-purpose definers", async () => {
    const queueTables = [
      "consumer_effects", "durable_jobs", "job_attempts", "job_enqueue_receipts",
      "outbox_deliveries", "outbox_events"
    ];
    const rls = await inspectorPool.query<{
      relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean;
    }>(
      "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class " +
      "JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace " +
      "WHERE pg_namespace.nspname = 'bm' AND relname = ANY($1::text[]) ORDER BY relname",
      [queueTables]
    );
    expect(rls.rows).toHaveLength(queueTables.length);
    expect(rls.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true);

    const policies = await inspectorPool.query<{
      tablename: string; policyname: string; roles: string[]; cmd: string; qual: string | null; with_check: string | null;
    }>(
      "SELECT tablename, policyname, roles::text[] AS roles, cmd, qual, with_check FROM pg_policies " +
      "WHERE schemaname = 'bm' AND tablename = ANY($1::text[]) ORDER BY tablename, policyname",
      [queueTables]
    );
    expect(policies.rows.some((row) => row.roles.includes("public") || row.roles.includes("bm_worker"))).toBe(false);
    expect(policies.rows.map((row) => row.policyname).sort()).toEqual([
      "consumer_effects_app_read", "consumer_effects_executor_access",
      // Migration 254 gives the closed customer archive reader tenant-filtered
      // SELECT on all six queues, without granting worker table access.
      "customer_export_reader", "customer_export_reader", "customer_export_reader",
      "customer_export_reader", "customer_export_reader", "customer_export_reader",
      "first_business_bootstrap_outbox_owner_insert",
      "outbox_deliveries_app_access", "outbox_deliveries_executor_access",
      "outbox_events_app_access", "outbox_events_executor_read", "outbox_events_foundation_insert",
      "queue_executor_command_access", "queue_executor_command_access",
      "queue_executor_command_access"
    ].sort());
    expect(policies.rows.filter((row) => row.policyname === "customer_export_reader")).toEqual(
      queueTables.map((tablename) => ({
        tablename, policyname: "customer_export_reader", roles: ["bm_bootstrap_owner"], cmd: "SELECT",
        qual: "(tenant_id = (NULLIF(current_setting('app.customer_export_tenant'::text, true), ''::text))::uuid)",
        with_check: null
      }))
    );

    const tableAcl = await inspectorPool.query<{
      relname: string; select_allowed: boolean; insert_allowed: boolean;
      update_allowed: boolean; delete_allowed: boolean; truncate_allowed: boolean;
      references_allowed: boolean; trigger_allowed: boolean;
    }>(
      "SELECT class.relname, " +
      "has_table_privilege('bm_worker', class.oid, 'SELECT') AS select_allowed, " +
      "has_table_privilege('bm_worker', class.oid, 'INSERT') AS insert_allowed, " +
      "has_table_privilege('bm_worker', class.oid, 'UPDATE') AS update_allowed, " +
      "has_table_privilege('bm_worker', class.oid, 'DELETE') AS delete_allowed, " +
      "has_table_privilege('bm_worker', class.oid, 'TRUNCATE') AS truncate_allowed, " +
      "has_table_privilege('bm_worker', class.oid, 'REFERENCES') AS references_allowed, " +
      "has_table_privilege('bm_worker', class.oid, 'TRIGGER') AS trigger_allowed " +
      "FROM pg_class AS class JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace " +
      "WHERE namespace.nspname = 'bm' AND class.relkind IN ('r', 'p') ORDER BY class.relname"
    );
    expect(tableAcl.rows.length).toBeGreaterThan(0);
    for (const row of tableAcl.rows) {
      expect(Object.values(row).slice(1).every((allowed) => allowed === false)).toBe(true);
    }
    expect((await inspectorPool.query(
      "SELECT has_table_privilege('bm_app', 'bm.outbox_deliveries', 'UPDATE') AS delivery_update, " +
      "has_table_privilege('bm_app', 'bm.consumer_effects', 'INSERT') AS effect_insert"
    )).rows[0]).toEqual({ delivery_update: false, effect_insert: false });

    const routines = await inspectorPool.query<{
      proname: string; prosecdef: boolean; proconfig: string[]; owner: string;
      worker_execute: boolean; public_execute: boolean; arguments: string;
      app_execute: boolean; bootstrap_execute: boolean;
    }>(
      "SELECT procedure.proname, procedure.prosecdef, procedure.proconfig, owner.rolname AS owner, " +
      "pg_get_function_identity_arguments(procedure.oid) AS arguments, " +
      "has_function_privilege('bm_worker', procedure.oid, 'EXECUTE') AS worker_execute, " +
      "has_function_privilege('public', procedure.oid, 'EXECUTE') AS public_execute, " +
      "has_function_privilege('bm_app', procedure.oid, 'EXECUTE') AS app_execute, " +
      "has_function_privilege('bm_bootstrap_executor', procedure.oid, 'EXECUTE') AS bootstrap_execute " +
      "FROM pg_proc AS procedure JOIN pg_namespace AS namespace ON namespace.oid = procedure.pronamespace " +
      "JOIN pg_roles AS owner ON owner.oid = procedure.proowner " +
      "WHERE namespace.nspname = 'bm' AND (procedure.proname LIKE 'queue_%' " +
      "OR procedure.proname IN ('customer_export_chunk','customer_export_claim','customer_export_fail','customer_export_file_page','customer_export_finish','customer_export_heartbeat','customer_export_snapshot') " +
      "OR procedure.proname IN ('accountant_cash','accountant_fuel','accountant_lottery','accountant_pay','accountant_payouts','accountant_sales','accountant_summary','auth_housekeeping','month_copy_claim','month_copy_derive','month_copy_save','msg_purge','accountant_mail_claim','accountant_mail_final','accountant_mail_recheck','accountant_mail_settle','calendar_autocopy','cash_weekend_autoconvert','delivery_channels_report','doc_fuel_due','doc_fuel_save','fuel_auto_fill_run','fuel_invoice_read_claim','fuel_invoice_read_fail','fuel_invoice_read_settle','guest_end_due','pnc_claim_next_job','pnc_comparison_claim','pnc_comparison_settle','pnc_image_source','pnc_settle_image','pnc_settle_job','pos_read_claim','pos_read_fail','pos_read_settle','qb_entry_saved','qb_send_end','qb_tokens_saved','qb_worker_due','qb_worker_month','qb_worker_send_plan'," +
      "'notification_dispatch_claim','notification_dispatch_healthy','notification_dispatch_settle','notification_process_event','notification_schedule_pos_reminders','notification_schedule_void'," +
      "'license_delivery_authorize','license_delivery_claim','license_delivery_healthy','license_delivery_settle','license_read_authorize','license_read_claim','license_read_settle','license_reminders_schedule','license_sms_authorize','license_sms_claim','license_sms_healthy','license_sms_schedule','license_sms_settle'," +
      "'reporting_claim','reporting_schedule','reporting_settle','tank_compliance_close_months','tank_gauge_server_claim','tank_gauge_server_settle','auto_clock_run','work_clock_autostop','worker_unresolved_failures')) ORDER BY procedure.proname, pg_get_function_identity_arguments(procedure.oid)"
    );
    expect(routines.rows.map((row) => row.proname)).toEqual([
      // A frozen copy of each closed month is read through the accountant reads, as that copy (migration 194, FIN-D).
      "accountant_cash", "accountant_fuel", "accountant_lottery",
      // Accountant emails when a closed month changes (owner, 19 Nov 2026).
      "accountant_mail_claim", "accountant_mail_final", "accountant_mail_recheck", "accountant_mail_settle",
      "accountant_pay", "accountant_payouts", "accountant_sales", "accountant_summary",
      // Expired sessions, one-time codes and rate-limit rows are removed hourly (security review L3, migration 277).
      "auth_housekeeping",
      // Hours counted from the schedule each minute (owner, 31 Dec 2026; migration 291).
      "auto_clock_run",
      // Cash reconciliation: weekend money joins PNC on Monday at 9 PM (owner, 16 Nov 2026).
      "calendar_autocopy",
      "cash_weekend_autoconvert",
      // Complete customer archives use only these fixed-purpose worker commands (migration 254).
      "customer_export_chunk", "customer_export_claim", "customer_export_fail", "customer_export_file_page",
      "customer_export_finish", "customer_export_heartbeat", "customer_export_snapshot", "customer_export_snapshot",
      // The worker says which delivery channels it can send (owner, 23 Nov 2026; Codex NTF-04).
      "delivery_channels_report",
      // Documents: the monthly fuel reconciliation (owner, 16 Nov 2026).
      "doc_fuel_due", "doc_fuel_save",
      // Fuel delivery invoices are read by the worker (owner, 19 Nov 2026).
      // Filling the fuel table from the tank gauge and register (owner, 13 Dec 2026).
      "fuel_auto_fill_run",
      "fuel_invoice_read_claim", "fuel_invoice_read_fail", "fuel_invoice_read_settle",
      // Guest employees whose end time has passed lose their access (owner, 15 Nov 2026).
      "guest_end_due",
      // Closed-purpose license reader and reminder delivery commands (LIC-01).
      "license_delivery_authorize", "license_delivery_claim", "license_delivery_healthy", "license_delivery_settle",
      "license_read_authorize", "license_read_claim", "license_read_settle", "license_reminders_schedule",
      // The SMS worker has only these closed-purpose commands (LIC-08).
      "license_sms_authorize", "license_sms_claim", "license_sms_healthy", "license_sms_schedule", "license_sms_settle",
      // Earlier closed versions for an accountant view added later (post-#240 audit CP15, migration 226).
      "month_copy_claim", "month_copy_derive", "month_copy_save",
      // Messages past their time are removed in small batches (owner, 25 Dec 2026; migration 284).
      "msg_purge",
      "notification_dispatch_claim", "notification_dispatch_healthy", "notification_dispatch_settle", "notification_process_event", "notification_schedule_pos_reminders", "notification_schedule_void",
      "pnc_claim_next_job", "pnc_comparison_claim", "pnc_comparison_settle", "pnc_image_source", "pnc_settle_image", "pnc_settle_job",
      // POS day and till reports are read by the worker (owner, 18 Nov 2026).
      "pos_read_claim", "pos_read_fail", "pos_read_settle",
      // QuickBooks: closed months go to connected companies by themselves (owner, 21 Nov 2026).
      "qb_entry_saved", "qb_send_end", "qb_tokens_saved", "qb_worker_due", "qb_worker_month", "qb_worker_send_plan",
      "queue_claim_next_evidence_noop_job", "queue_claim_next_evidence_verify_job",
      "queue_claim_next_foundation_delivery",
      "queue_enqueue_next_evidence_noop", "queue_enqueue_next_evidence_verify",
      "queue_settle_evidence_noop_failure", "queue_settle_evidence_noop_success",
      "queue_settle_evidence_verify_failure", "queue_settle_evidence_verify_success",
      "queue_settle_foundation_delivery_failure",
      "queue_settle_foundation_delivery_success", "queue_worker_principal",
      "reporting_claim", "reporting_schedule", "reporting_settle",
      // Tank gauges read through a secure tunnel (owner, 12 Dec 2026; migration 265).
      "tank_compliance_close_months",
      "tank_gauge_server_claim", "tank_gauge_server_settle",
      // Forgotten clock-outs are closed an hour after the shift ends (owner, 16 Nov 2026).
      "work_clock_autostop",
      // Readiness reads the jobs still failed (post-#252 audit CP16, migration 229).
      "worker_unresolved_failures"
    ]);
    const archiveWorkerRoutines = new Set([
      "customer_export_chunk", "customer_export_claim", "customer_export_fail", "customer_export_file_page",
      "customer_export_finish", "customer_export_heartbeat", "customer_export_snapshot"
    ]);
    for (const routine of routines.rows) {
      expect(routine).toMatchObject({
        prosecdef: true, proconfig: ["search_path=pg_catalog"],
        owner: archiveWorkerRoutines.has(routine.proname) ? "bm_bootstrap_owner" : "bm_queue_executor",
        public_execute: false
      });
      expect(routine.worker_execute).toBe(routine.proname !== "queue_worker_principal");
      expect(routine.arguments).not.toMatch(/tenant|service|consumer|handler|regclass|\bname\b|schema|table/iu);
    }
    expect(routines.rows.filter((row) => row.proname === "customer_export_snapshot")).toEqual([
      "requested_export uuid, capability uuid",
      "requested_export uuid, capability uuid, requested_maximum_bytes bigint"
    ].map((arguments_) => ({
      proname: "customer_export_snapshot", arguments: arguments_, owner: "bm_bootstrap_owner",
      prosecdef: true, proconfig: ["search_path=pg_catalog"], worker_execute: true,
      public_execute: false, app_execute: false, bootstrap_execute: false
    })));
    const allWorkerFunctions = await inspectorPool.query<{ proname: string }>(
      "SELECT procedure.proname FROM pg_proc AS procedure " +
      "JOIN pg_namespace AS namespace ON namespace.oid = procedure.pronamespace " +
      "WHERE namespace.nspname = 'bm' AND has_function_privilege('bm_worker', procedure.oid, 'EXECUTE') " +
      "ORDER BY procedure.proname"
    );
    expect(allWorkerFunctions.rows.map((row) => row.proname)).toEqual(
      routines.rows.filter((row) => row.worker_execute).map((row) => row.proname).sort()
    );
    const separation = await inspectorPool.query(
      "SELECT pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') AS worker_executor, " +
      "pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') AS app_executor, " +
      "has_schema_privilege('bm_worker', 'bm', 'CREATE') AS worker_create, " +
      "has_schema_privilege('bm_queue_executor', 'bm', 'CREATE') AS executor_create"
    );
    expect(separation.rows[0]).toEqual({
      worker_executor: false, app_executor: false, worker_create: false, executor_create: false
    });
    const roles = await inspectorPool.query(
      "SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolbypassrls " +
      "FROM pg_roles WHERE rolname IN ('bm_worker', 'bm_queue_executor') ORDER BY rolname"
    );
    expect(roles.rows).toEqual([
      { rolname: "bm_queue_executor", rolcanlogin: false, rolsuper: false, rolcreatedb: false,
        rolcreaterole: false, rolinherit: false, rolbypassrls: false },
      { rolname: "bm_worker", rolcanlogin: false, rolsuper: false, rolcreatedb: false,
        rolcreaterole: false, rolinherit: false, rolbypassrls: false }
    ]);
  });

  it("denies worker reads and every raw queue mutation", async () => {
    const operations = [
      "SELECT * FROM bm.outbox_deliveries", "SELECT * FROM bm.consumer_effects",
      "SELECT * FROM bm.durable_jobs", "SELECT * FROM bm.job_attempts",
      "SELECT * FROM bm.job_enqueue_receipts",
      "UPDATE bm.outbox_deliveries SET status = 'processed' WHERE false",
      "INSERT INTO bm.consumer_effects DEFAULT VALUES",
      "UPDATE bm.durable_jobs SET status = status WHERE false",
      "INSERT INTO bm.job_attempts DEFAULT VALUES",
      "DELETE FROM bm.job_enqueue_receipts WHERE false"
    ];
    for (const sql of operations) {
      await expect(withWorker((client) => client.query(sql))).rejects.toThrow(/permission denied/u);
    }
  });

  it("denies raw app queue settlement while normal command flow succeeds", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    await expect(withRawTenantTransaction(pool, tenantA.tenantId, (client) =>
      client.query("UPDATE bm.outbox_deliveries SET status = 'processed' WHERE event_id = $1", [bundle.eventId])
    )).rejects.toThrow(/permission denied/u);
    await expect(withRawTenantTransaction(pool, tenantA.tenantId, (client) =>
      client.query(
        "INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect) VALUES ($1, $2, $3, '{}')",
        [tenantA.tenantId, evidenceJobEnqueuer, bundle.eventId]
      )
    )).rejects.toThrow(/permission denied/u);
    expect(await enqueue(bundle)).toBeTypeOf("string");
  });

  it("keeps command internals and executor escalation unavailable", async () => {
    await expect(withRawTenantTransaction(pool, tenantA.tenantId, (client) =>
      client.query("SELECT bm.queue_claim_next_evidence_noop_job(30)")
    )).rejects.toThrow(/permission denied/u);
    await expect(withWorker((client) => client.query("SELECT bm.queue_worker_principal()")))
      .rejects.toThrow(/permission denied/u);
    await expect(withWorker((client) => client.query("SET LOCAL ROLE bm_queue_executor")))
      .rejects.toThrow(/permission denied/u);
    await expect(withWorkerTransaction(pool, async () => undefined))
      .rejects.toThrow(/permission denied to set role/u);
  });

  it.each([
    { actor: randomUUID() },
    { support: randomUUID() },
    { actor: randomUUID(), support: randomUUID() },
    { actor: randomUUID() }
  ])("rejects actor/support contamination before a queue claim %#", async (context) => {
    await expect(withWorker(async (client) => {
      if (context.actor !== undefined) {
        await client.query("SELECT set_config('app.actor_id', $1, true)", [context.actor]);
      }
      if (context.support !== undefined) {
        await client.query("SELECT set_config('app.support_grant_id', $1, true)", [context.support]);
      }
      await client.query("SELECT bm.queue_claim_next_evidence_noop_job(30)");
    })).rejects.toThrow(/reject actor or support context/u);
  });

  it("ignores forged tenant/service settings and derives tenant/principal from the database", async () => {
    const first = await createEvidenceBundle(tenantB);
    await delay(10);
    await createEvidenceBundle(tenantA);
    const enqueued = await withWorker(async (client) => {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA.tenantId]);
      await client.query("SELECT set_config('app.worker_service', 'forged-service', true)");
      return client.query<{ result: { tenant_id: string; event_id: string; worker_principal: string } }>(
        "SELECT bm.queue_enqueue_next_evidence_noop() AS result"
      );
    });
    expect(enqueued.rows[0]?.result).toMatchObject({
      tenant_id: tenantB.tenantId, event_id: first.eventId,
      worker_principal: "bm_test_worker_runtime"
    });
    const claim = await claimExpected();
    expect(claim).toMatchObject({ tenantId: tenantB.tenantId, workerService: "bm_test_worker_runtime" });
    await expect(executeClaimedDurableJob(workerPool, {
      ...claim, tenantId: tenantA.tenantId, workerService: "forged-service"
    })).resolves.toEqual({ status: "succeeded", jobId: claim.jobId });
  });

  it("hides capabilities from table reads and rejects guesses from another session", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle);
    const claim = await claimExpected();
    await expect(withWorker((client) =>
      client.query("SELECT lease_token FROM bm.durable_jobs WHERE id = $1", [jobId])
    )).rejects.toThrow(/permission denied/u);
    const guessed = await withWorker((client) => client.query<{ settled: boolean }>(
      "SELECT bm.queue_settle_evidence_noop_success($1, $2, $3, $4) AS settled",
      [jobId, claim.attemptNumber, randomUUID(), claim.jobVersion]
    ));
    expect(guessed.rows[0]?.settled).toBe(false);
    await expect(claimNextDurableJob(workerPool)).resolves.toEqual({ status: "idle" });
    await expect(executeClaimedDurableJob(workerPool, claim)).resolves.toEqual({ status: "succeeded", jobId });
  });

  it("documents copied valid capabilities as bearer credentials for the authenticated principal", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle);
    const claim = await claimExpected();
    const copied = await withWorker((client) => client.query<{ settled: boolean }>(
      "SELECT bm.queue_settle_evidence_noop_success($1, $2, $3, $4) AS settled",
      [jobId, claim.attemptNumber, claim.leaseToken, claim.jobVersion]
    ));
    expect(copied.rows[0]?.settled).toBe(true);
    await expect(executeClaimedDurableJob(workerPool, claim)).rejects.toBeInstanceOf(StaleJobLeaseError);
  });

  it("rejects wrong job, token, attempt, and version without consuming the capability", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle);
    const claim = await claimExpected();
    for (const forged of [
      { ...claim, jobId: randomUUID() }, { ...claim, leaseToken: randomUUID() },
      { ...claim, attemptNumber: claim.attemptNumber + 1 },
      { ...claim, jobVersion: claim.jobVersion + 1 }
    ]) {
      await expect(executeClaimedDurableJob(workerPool, forged)).rejects.toBeInstanceOf(StaleJobLeaseError);
    }
    await expect(executeClaimedDurableJob(workerPool, claim)).resolves.toEqual({ status: "succeeded", jobId });
  });

  it("does not transfer a valid capability between jobs", async () => {
    const firstId = await enqueue(await createEvidenceBundle(tenantA));
    const secondId = await enqueue(await createEvidenceBundle(tenantB));
    const first = await claimExpected();
    const second = await claimExpected();
    await expect(executeClaimedDurableJob(workerPool, { ...first, leaseToken: second.leaseToken }))
      .rejects.toBeInstanceOf(StaleJobLeaseError);
    await expect(executeClaimedDurableJob(workerPool, first)).resolves.toEqual({ status: "succeeded", jobId: firstId });
    await expect(executeClaimedDurableJob(workerPool, second)).resolves.toEqual({ status: "succeeded", jobId: secondId });
  });

  it("allows one concurrent claim winner and one open attempt", async () => {
    const jobId = await enqueue(await createEvidenceBundle(tenantA));
    const results = await Promise.all([claimNextDurableJob(workerPool), claimNextDurableJob(workerPool)]);
    expect(results.filter((result) => result.status === "claimed")).toHaveLength(1);
    expect(results.filter((result) => result.status === "idle")).toHaveLength(1);
    const winner = results.find((result) => result.status === "claimed");
    if (winner?.status !== "claimed") throw new Error("Expected claim winner.");
    await withInspector(tenantA, async (client) => {
      const row = await client.query(
        "SELECT count(*)::int AS attempts FROM bm.job_attempts WHERE job_id = $1 AND outcome = 'running'",
        [jobId]
      );
      expect(row.rows[0]).toEqual({ attempts: 1 });
    });
    await executeClaimedDurableJob(workerPool, winner.claim);
  });

  it.each([0, 3601, 1.5])("rejects invalid lease duration %s before a claim", async (duration) => {
    await expect(claimNextDurableJob(workerPool, duration)).rejects.toThrow(/Lease duration/u);
  });

  it("uses database time and half-open expiry semantics", async () => {
    const boundary = await withWorker((client) => client.query<{
      before: boolean; equal: boolean; after: boolean;
    }>(
      `WITH authoritative AS (SELECT clock_timestamp() AS database_now)
       SELECT database_now < database_now + interval '1 millisecond' AS before,
              database_now < database_now AS equal,
              database_now < database_now - interval '1 millisecond' AS after
         FROM authoritative`
    ));
    expect(boundary.rows[0]).toEqual({ before: true, equal: false, after: false });
  });

  it("reclaims expiry, preserves attempts, and rejects the stale capability", async () => {
    const jobId = await enqueue(await createEvidenceBundle(tenantA));
    const first = await claimExpected(1);
    await delay(1100);
    const second = await claimExpected();
    expect(second.attemptNumber).toBe(2);
    expect(second.leaseToken).not.toBe(first.leaseToken);
    await expect(executeClaimedDurableJob(workerPool, first)).rejects.toBeInstanceOf(StaleJobLeaseError);
    await expect(executeClaimedDurableJob(workerPool, second)).resolves.toEqual({ status: "succeeded", jobId });
    await withInspector(tenantA, async (client) => {
      const rows = await client.query(
        "SELECT attempt_number, outcome FROM bm.job_attempts WHERE job_id = $1 ORDER BY attempt_number", [jobId]
      );
      expect(rows.rows).toEqual([
        { attempt_number: 1, outcome: "lease_expired" },
        { attempt_number: 2, outcome: "succeeded" }
      ]);
    });
  });

  it("rolls back a conflicting effect, records retry/backoff, then succeeds exactly once", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle);
    await withInspector(tenantA, (client) => client.query(
      "INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect) VALUES ($1, $2, $3, $4::jsonb)",
      [tenantA.tenantId, evidenceNoopWorker, bundle.eventId, JSON.stringify({ conflicting: true })]
    ));
    await expect(executeClaimedDurableJob(workerPool, await claimExpected())).resolves.toMatchObject({
      status: "retryable", jobId
    });
    await withInspector(tenantA, async (client) => {
      expect((await client.query(
        "SELECT status, last_error_code, extract(epoch FROM available_at - failed_at)::int AS retry_seconds " +
        "FROM bm.durable_jobs WHERE id = $1", [jobId]
      )).rows[0]).toEqual({ status: "retryable", last_error_code: "HANDLER_FAILED", retry_seconds: 1 });
      await client.query(
        "DELETE FROM bm.consumer_effects WHERE tenant_id = $1 AND consumer = $2 AND event_id = $3",
        [tenantA.tenantId, evidenceNoopWorker, bundle.eventId]
      );
    });
    await delay(1100);
    await expect(processOneEvidenceNoopJob(workerPool)).resolves.toEqual({ status: "succeeded", jobId });
  });

  it("quarantines a fixed-handler conflict at max attempts without overwriting the effect", async () => {
    const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    const jobId = await insertDirectJob(tenantA, bundle, evidenceNoopJobType, 1);
    await withInspector(tenantA, (client) => client.query(
      "INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect) VALUES ($1, $2, $3, $4::jsonb)",
      [tenantA.tenantId, evidenceNoopWorker, bundle.eventId, JSON.stringify({ conflicting: true })]
    ));
    await expect(executeClaimedDurableJob(workerPool, await claimExpected())).resolves.toMatchObject({
      status: "quarantined", jobId
    });
    await withInspector(tenantA, async (client) => {
      expect((await client.query(
        `SELECT status,
          (SELECT outcome FROM bm.job_attempts WHERE job_id = $1 AND attempt_number = 1) AS outcome,
          (SELECT count(*)::int FROM bm.consumer_effects WHERE event_id = $2 AND consumer = $3) AS effects
         FROM bm.durable_jobs WHERE id = $1`,
        [jobId, bundle.eventId, evidenceNoopWorker]
      )).rows[0]).toEqual({ status: "quarantined", outcome: "quarantined", effects: 1 });
      await client.query(
        "DELETE FROM bm.consumer_effects WHERE tenant_id = $1 AND consumer = $2 AND event_id = $3",
        [tenantA.tenantId, evidenceNoopWorker, bundle.eventId]
      );
    });
  });

  it("quarantines unknown work through database-derived policy", async () => {
    const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    const jobId = await insertDirectJob(tenantA, bundle, "internal.evidence.unknown.v1", 3);
    const result = await executeClaimedDurableJob(workerPool, await claimExpected());
    expect(result).toEqual({
      status: "quarantined", jobId, error: "Unsupported durable job type or handler version."
    });
    await withInspector(tenantA, async (client) => {
      expect((await client.query(
        "SELECT status, last_error_code FROM bm.durable_jobs WHERE id = $1", [jobId]
      )).rows[0]).toEqual({ status: "quarantined", last_error_code: "UNSUPPORTED_JOB" });
    });
  });

  // Post-#252 audit CP16 (migration 229): the worker's readiness reads the jobs still failed. Job A stays failed while
  // job B of the same consumer succeeds or fails on its own; resolving A leaves the others.
  it("keeps each failed job until it is resolved, whatever other jobs of the consumer do", async () => {
    const unresolved = async () => withInspector(tenantA, async (client) => {
      await client.query("SET LOCAL ROLE bm_queue_executor");
      return (await client.query<{ record_key: string }>("SELECT record_key FROM bm.worker_unresolved_jobs() WHERE tenant_id = $1 AND kind = 'durable_job'", [tenantA.tenantId])).rows.map((r) => r.record_key);
    });
    const failJob = async () => {
      const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
      const id = await insertDirectJob(tenantA, bundle, "internal.evidence.unknown.v1", 3);
      expect(await executeClaimedDurableJob(workerPool, await claimExpected())).toMatchObject({ status: "quarantined", jobId: id });
      return id;
    };
    const a = await failJob();
    expect(await unresolved()).toContain(a);
    // Job B of the same consumer succeeds: A is still failed.
    const okBundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    const b = await insertDirectJob(tenantA, okBundle, "internal.evidence.noop.v1", 3);
    expect(await executeClaimedDurableJob(workerPool, await claimExpected())).toMatchObject({ status: "succeeded", jobId: b });
    expect(await unresolved()).toContain(a);
    const counted = await readWorkerUnresolvedFailures(workerPool);
    expect(counted?.[evidenceNoopWorker]).toBeGreaterThanOrEqual(1);
    // A second failed job, then A is resolved by an operator: only the second is left.
    const c = await failJob();
    await withInspector(tenantA, async (client) => {
      await client.query("SET LOCAL ROLE bm_queue_executor");
      await client.query("SELECT bm.worker_failure_resolve($1, 'durable_job', $2, 'ops', 'Unknown test work, nothing to do')", [tenantA.tenantId, a]);
    });
    await expect(withInspector(tenantA, async (client) => {
      await client.query("SET LOCAL ROLE bm_queue_executor");
      await client.query("SELECT bm.worker_failure_resolve($1, 'durable_job', $2, 'ops', 'Not quarantined')", [tenantA.tenantId, b]);
    })).rejects.toMatchObject({ code: "BM404" });
    expect(await unresolved()).toEqual(expect.arrayContaining([c]));
    expect(await unresolved()).not.toContain(a);
    // A quarantined job cannot be moved back by hand (the durable job states are one-way), so it stays resolved.
    await expect(withInspector(tenantA, (client) => client.query(
      "UPDATE bm.durable_jobs SET status = 'pending', version = version + 1 WHERE id = $1", [a]))).rejects.toBeTruthy();
  });

  it("atomically links and deduplicates evidence enqueue work", async () => {
    const bundle = await createEvidenceBundle(tenantA);
    const jobId = await enqueue(bundle);
    await withInspector(tenantA, (client) => client.query(
      "UPDATE bm.outbox_deliveries SET status = 'retryable', processed_at = NULL, " +
      "available_at = transaction_timestamp() WHERE event_id = $1 AND consumer = $2",
      [bundle.eventId, evidenceJobEnqueuer]
    ));
    await expect(processOneEvidenceJobEnqueue(workerPool)).resolves.toEqual({
      status: "enqueued", eventId: bundle.eventId, jobId
    });
    await withInspector(tenantA, async (client) => {
      const row = await client.query(
        "SELECT (SELECT count(*)::int FROM bm.durable_jobs WHERE id = $1) AS jobs, " +
        "(SELECT count(*)::int FROM bm.job_enqueue_receipts WHERE job_id = $1) AS receipts, " +
        "(SELECT count(*)::int FROM bm.consumer_effects WHERE event_id = $2 AND consumer = $3) AS effects",
        [jobId, bundle.eventId, evidenceJobEnqueuer]
      );
      expect(row.rows[0]).toEqual({ jobs: 1, receipts: 1, effects: 1 });
    });
    await processOneEvidenceNoopJob(workerPool);
  });

  it("quarantines injected enqueue payloads without arbitrary work", async () => {
    const bundle = await createEvidenceBundle(tenantA, {
      eventPayload: {
        evidence_id: randomUUID(), evidence_object_version: 1,
        job_type: "internal.shell.execute.v1", tenant_id: tenantB.tenantId
      }
    });
    await expect(processOneEvidenceJobEnqueue(workerPool)).resolves.toMatchObject({
      status: "quarantined", eventId: bundle.eventId
    });
    await withInspector(tenantA, async (client) => {
      expect((await client.query(
        "SELECT status, attempt_count, " +
        "(SELECT count(*)::int FROM bm.durable_jobs WHERE source_outbox_event_id = $1) AS jobs " +
        "FROM bm.outbox_deliveries WHERE event_id = $1", [bundle.eventId]
      )).rows[0]).toEqual({ status: "quarantined", attempt_count: 1, jobs: 0 });
    });
  });

  it.each([
    { handler: "arbitrary" }, { file_bytes_base64: "YQ==" }, { bytes: [1, 2, 3] },
    { tenant_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1" }, { arbitrary: true },
    { oversized: "x".repeat(16_384) }
  ])("rejects malformed registered-job payload at the database boundary %#", async (extra) => {
    const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    await expect(insertDirectJob(
      tenantA, bundle, evidenceNoopJobType, 3,
      { evidence_id: bundle.evidenceId, evidence_object_version: 1, ...extra }
    )).rejects.toThrow(/registered_payload_shape|check constraint/u);
  });

  it.each([null, [], "payload"])("rejects non-object registered-job payload %#", async (payload) => {
    const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    await expect(insertDirectJob(tenantA, bundle, evidenceNoopJobType, 3, payload))
      .rejects.toThrow(/check constraint/u);
  });

  it("denies direct tenant ownership mutation to both runtime roles", async () => {
    const bundle = await createEvidenceBundle(tenantA, { includeDelivery: false });
    const jobId = await insertDirectJob(tenantA, bundle, evidenceNoopJobType, 3);
    await expect(withWorker((client) => client.query(
      "UPDATE bm.durable_jobs SET tenant_id = $2 WHERE id = $1", [jobId, tenantB.tenantId]
    ))).rejects.toThrow(/permission denied/u);
    await expect(withRawTenantTransaction(pool, tenantA.tenantId, (client) => client.query(
      "UPDATE bm.durable_jobs SET tenant_id = $2 WHERE id = $1", [jobId, tenantB.tenantId]
    ))).rejects.toThrow(/permission denied/u);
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
    await service.query(boundary);
    await service.query("BEGIN");
    await service.query("SET LOCAL ROLE bm_worker");
    const clean = await service.query<{
      tenant_id: string | null; actor_id: string | null;
      worker_service: string | null; support_grant_id: string | null;
    }>(
      `SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant_id,
        NULLIF(current_setting('app.actor_id', true), '') AS actor_id,
        NULLIF(current_setting('app.worker_service', true), '') AS worker_service,
        NULLIF(current_setting('app.support_grant_id', true), '') AS support_grant_id`
    );
    expect(clean.rows[0]).toEqual({
      tenant_id: null, actor_id: null, worker_service: null, support_grant_id: null
    });
    await service.query("ROLLBACK");
  } finally { await service.query("ROLLBACK").catch(() => undefined); service.release(); }
}

describe("MG-02 pooled context cleanup", () => {
  it("does not leak evidence/job tenant context after COMMIT", () => proveContextCleanup("COMMIT"));
  it("does not leak evidence/job tenant context after ROLLBACK", () => proveContextCleanup("ROLLBACK"));
});
