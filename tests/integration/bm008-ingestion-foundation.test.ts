import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabasePool,
  createTenantFoundation,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  withEvidenceActorTransaction,
  type TenantClient
} from "@bm/database";
import {
  buildPrivateEvidenceObjectKey,
  createLocalPrivateObjectStorage,
  sha256Bytes,
  type PrivateObjectStorage
} from "@bm/integrations";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (testDatabaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
const pool = createDatabasePool(testDatabaseUrl);

interface Fixture {
  readonly tenantId: string;
  readonly actorId: string;
  readonly locationId: string;
}

const bytes = new TextEncoder().encode("%PDF-1.4\n% synthetic BM-008\n%%EOF\n");
const digest = sha256Bytes(bytes);
let root: string;
let storage: PrivateObjectStorage;
let tenantA: Fixture;
let tenantB: Fixture;

async function fixture(label: string): Promise<Fixture> {
  const tenantId = randomUUID();
  const actorId = await provisionIdentity(pool, {
    name: `Synthetic BM-008 ${label} owner`,
    email: `bm008-${label.toLowerCase()}-${randomUUID()}@example.invalid`,
    emailVerified: true
  });
  const locationId = randomUUID();
  await createTenantFoundation(pool, {
    tenantId,
    tenantName: `Synthetic BM-008 ${label} tenant`,
    legalEntityId: randomUUID(),
    legalEntityName: `Synthetic BM-008 ${label} entity`,
    locationId,
    locationName: `Synthetic BM-008 ${label} location`,
    locationType: "gas_station",
    timezone: "America/New_York",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  await provisionTenantPrimaryOwner(pool, tenantId, actorId);
  return { tenantId, actorId, locationId };
}

function byteStream(): AsyncIterable<Uint8Array> {
  return (async function* () {
    for (let offset = 0; offset < bytes.byteLength; offset += 7) {
      yield bytes.subarray(offset, Math.min(offset + 7, bytes.byteLength));
    }
  })();
}

async function putOriginal(fixtureValue: Fixture, evidenceId: string) {
  const key = buildPrivateEvidenceObjectKey({
    tenantId: fixtureValue.tenantId, evidenceId, objectVersion: 1
  });
  const stored = await storage.put({
    tenantId: fixtureValue.tenantId,
    evidenceId,
    objectVersion: 1,
    key,
    mediaType: "application/pdf",
    expectedByteSize: BigInt(bytes.byteLength),
    expectedSha256: digest,
    body: byteStream()
  });
  return stored;
}

async function insertAccepted(
  client: TenantClient,
  fixtureValue: Fixture,
  evidenceId: string,
  stored: Awaited<ReturnType<typeof putOriginal>>
): Promise<void> {
  await client.query(
    `INSERT INTO bm.evidence_objects
      (tenant_id, id, location_id, purpose, source_kind, sensitivity, status,
       current_object_version, created_by_actor_id, retention_record_type,
       retention_policy_version, archive_after)
     VALUES ($1, $2, $3, 'pnc_report', 'manual_upload', 'operational', 'clean',
       1, $4, 'evidence', 1, transaction_timestamp() + interval '3 years')`,
    [fixtureValue.tenantId, evidenceId, fixtureValue.locationId, fixtureValue.actorId]
  );
  await client.query(
    `INSERT INTO bm.evidence_object_versions
      (tenant_id, evidence_id, object_version, original_filename, media_type, byte_size,
       checksum_sha256, storage_provider, storage_key, provider_object_version, created_by_actor_id)
     VALUES ($1, $2, 1, 'synthetic.pdf', 'application/pdf', $3, $4, $5, $6, $7, $8)`,
    [fixtureValue.tenantId, evidenceId, bytes.byteLength, digest, stored.provider,
      stored.key, stored.providerObjectVersion ?? null, fixtureValue.actorId]
  );
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "bm008-private-integration-"));
  storage = createLocalPrivateObjectStorage(root);
  [tenantA, tenantB] = await Promise.all([fixture("A"), fixture("B")]);
});

afterAll(async () => {
  await pool.end();
  await rm(root, { recursive: true, force: true });
});

describe("BM-008 Foundation handoff", () => {
  it("proves the intake declaration has no durable schema fields and lifecycle mutation remains guarded", async () => {
    const columns = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'bm' AND table_name = 'evidence_objects'`
    );
    const names = columns.rows.map((row) => row.column_name);
    expect(names).not.toContain("original_filename");
    expect(names).not.toContain("declared_media_type");
    expect(names).not.toContain("declared_byte_size");
    expect(names).not.toContain("declared_checksum_sha256");

    const evidenceId = randomUUID();
    await expect(withEvidenceActorTransaction(pool, tenantA.actorId, tenantA.tenantId, async (client) => {
      await client.query(
        `INSERT INTO bm.evidence_objects
          (tenant_id, id, location_id, purpose, source_kind, sensitivity, status,
           created_by_actor_id, retention_record_type, retention_policy_version, archive_after)
         VALUES ($1, $2, $3, 'pnc_report', 'manual_upload', 'operational',
           'awaiting_content', $4, 'evidence', 1, transaction_timestamp() + interval '3 years')`,
        [tenantA.tenantId, evidenceId, tenantA.locationId, tenantA.actorId]
      );
      await client.query(
        "UPDATE bm.evidence_objects SET status = 'quarantined', version = version + 1 WHERE id = $1",
        [evidenceId]
      );
    })).rejects.toMatchObject({ code: "42501" });
  });

  it("keeps a post-storage DB failure private, detectable, and absent from clean database state", async () => {
    const evidenceId = randomUUID();
    const stored = await putOriginal(tenantA, evidenceId);
    await expect(withEvidenceActorTransaction(pool, tenantA.actorId, tenantA.tenantId, async (client) => {
      await insertAccepted(client, tenantA, evidenceId, stored);
      throw new Error("synthetic commit failure");
    })).rejects.toThrow("synthetic commit failure");

    const result = await withEvidenceActorTransaction(pool, tenantA.actorId, tenantA.tenantId, (client) =>
      client.query("SELECT status FROM bm.evidence_objects WHERE id = $1", [evidenceId])
    );
    expect(result.rowCount).toBe(0);
    await expect(storage.open({
      tenantId: tenantA.tenantId, evidenceId, objectVersion: 1, key: stored.key,
      ...(stored.providerObjectVersion === undefined ? {} : {
        providerObjectVersion: stored.providerObjectVersion
      })
    })).resolves.toMatchObject({ byteSize: BigInt(bytes.byteLength), sha256: digest });
  });

  it("keeps duplicate candidates tenant-local and preserves separate logical evidence", async () => {
    const a1 = randomUUID(), a2 = randomUUID(), b1 = randomUUID();
    const [storedA1, storedA2, storedB1] = await Promise.all([
      putOriginal(tenantA, a1), putOriginal(tenantA, a2), putOriginal(tenantB, b1)
    ]);
    await withEvidenceActorTransaction(pool, tenantA.actorId, tenantA.tenantId, async (client) => {
      await insertAccepted(client, tenantA, a1, storedA1);
      await insertAccepted(client, tenantA, a2, storedA2);
    });
    await withEvidenceActorTransaction(pool, tenantB.actorId, tenantB.tenantId, (client) =>
      insertAccepted(client, tenantB, b1, storedB1)
    );

    const candidates = await withEvidenceActorTransaction(
      pool, tenantA.actorId, tenantA.tenantId,
      (client) => client.query<{ evidence_id: string }>(
        `SELECT evidence_id FROM bm.evidence_object_versions
          WHERE checksum_sha256 = $1 AND byte_size = $2 ORDER BY evidence_id`,
        [digest, bytes.byteLength]
      )
    );
    expect(candidates.rows.map((row) => row.evidence_id).sort()).toEqual([a1, a2].sort());
    expect(candidates.rows.some((row) => row.evidence_id === b1)).toBe(false);
    const foreignProbe = await withEvidenceActorTransaction(
      pool, tenantA.actorId, tenantA.tenantId,
      (client) => client.query("SELECT evidence_id FROM bm.evidence_object_versions WHERE evidence_id = $1", [b1])
    );
    expect(foreignProbe.rowCount).toBe(0);
  });
});
