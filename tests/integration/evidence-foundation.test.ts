import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  StaleJobLeaseError,
  addTenantMembership,
  assignLocation,
  claimNextEvidenceVerificationJob,
  commitEvidenceContent,
  createDatabasePool,
  createTenantFoundation,
  delegatePermission,
  findEvidenceDuplicateCandidates,
  getEvidenceOperation,
  listEvidenceReconciliationMarkers,
  processOneEvidenceVerificationJobEnqueue,
  provisionTenantPrimaryOwner,
  quarantineEvidenceContent,
  recordEvidenceReconciliationMarker,
  rejectEvidenceContent,
  settleEvidenceVerificationFailure,
  settleEvidenceVerificationSuccess,
  startEvidenceIntake,
  withWorkerTransaction,
  type EvidenceCommitResult,
  type EvidenceVerificationClaim
} from "@bm/database";
import { withPolicyTransaction } from "../../packages/database/src/pool.js";
import {
  approveSupportGrant,
  requestSupportGrant,
  revokeSupportGrant
} from "../legacy-support-fixture.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || workerUrl === undefined || migrationUrl === undefined) {
  throw new Error("Foundation evidence integration tests require all three test database URLs.");
}

const pool = createDatabasePool(runtimeUrl);
const workerPool = createDatabasePool(workerUrl);
const inspectorPool = createDatabasePool(migrationUrl);
const checksum = "a".repeat(64);

interface Fixture {
  readonly tenantId: string;
  readonly ownerId: string;
  readonly ownerMembershipId: string;
  readonly legalEntityId: string;
  readonly locationId: string;
  readonly otherLocationId: string;
}

let tenantA: Fixture;
let tenantB: Fixture;
let partnerId: string;
let managerId: string;
let employeeId: string;

async function fixture(label: string): Promise<Fixture> {
  const tenantId = randomUUID();
  const ownerId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  const otherLocationId = randomUUID();
  await createTenantFoundation(pool, {
    tenantId,
    actorId: ownerId,
    legalEntityId,
    locationId,
    tenantName: `Synthetic BM-008 Foundation ${label} tenant`,
    legalEntityName: `Synthetic BM-008 Foundation ${label} entity`,
    locationName: `Synthetic BM-008 Foundation ${label} primary location`,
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
    [ownerId, `Synthetic BM-008 ${label} owner`, `bm008-${label}-${ownerId}@example.invalid`]
  );
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerId);
  await withPolicyTransaction(pool, { actorId: ownerId, tenantId }, (client) => client.query(
    `INSERT INTO bm.locations
      (tenant_id, id, legal_entity_id, name, location_type, timezone, currency,
       currency_precision, pnc_window_cutoff, business_day_cutoff)
     VALUES ($1,$2,$3,$4,'gas_station','America/New_York','USD',2,'22:00','04:00')`,
    [tenantId, otherLocationId, legalEntityId, `Synthetic BM-008 ${label} other location`]
  ));
  return { tenantId, ownerId, ownerMembershipId, legalEntityId, locationId, otherLocationId };
}

function intakeInput(
  selected: Fixture,
  overrides: Partial<Parameters<typeof startEvidenceIntake>[1]> = {}
): Parameters<typeof startEvidenceIntake>[1] {
  return {
    tenantId: selected.tenantId,
    actorId: selected.ownerId,
    locationId: selected.locationId,
    originalFilename: "verified-report.pdf",
    declaredMediaType: "application/pdf",
    declaredByteSize: 5,
    declaredChecksumSha256: checksum,
    purpose: "pos_report",
    idempotencyKey: randomUUID(),
    ...overrides
  };
}

async function start(selected: Fixture, overrides = {}) {
  return startEvidenceIntake(pool, intakeInput(selected, overrides));
}

function canonicalKey(selected: Fixture, evidenceId: string, objectVersion = 1): string {
  return `tenants/${selected.tenantId}/evidence/${evidenceId}/versions/${objectVersion}/original`;
}

async function commit(
  selected: Fixture,
  evidenceId: string,
  overrides: Partial<Parameters<typeof commitEvidenceContent>[1]> = {}
): Promise<EvidenceCommitResult> {
  return commitEvidenceContent(pool, {
    tenantId: selected.tenantId,
    actorId: selected.ownerId,
    evidenceId,
    expectedEvidenceVersion: 1,
    objectVersion: 1,
    actualMediaType: "application/pdf",
    actualByteSize: 5,
    actualChecksumSha256: checksum,
    storageProvider: "local-test",
    storageKey: canonicalKey(selected, evidenceId),
    idempotencyKey: randomUUID(),
    ...overrides
  });
}

async function drainVerificationWork(): Promise<void> {
  for (let index = 0; index < 500; index += 1) {
    if ((await processOneEvidenceVerificationJobEnqueue(workerPool)).status === "idle") break;
  }
  for (let index = 0; index < 500; index += 1) {
    const result = await claimNextEvidenceVerificationJob(workerPool);
    if (result.status === "idle") break;
    if (result.status === "claimed") {
      await settleEvidenceVerificationSuccess(workerPool, result.claim, {
        objectState: "present",
        checksumSha256: result.claim.storedChecksumSha256,
        byteSize: result.claim.storedByteSize,
        detectedMediaType: result.claim.storedMediaType
      });
    }
  }
}

async function enqueueExpected(expectedEventId: string): Promise<string> {
  for (let index = 0; index < 500; index += 1) {
    const result = await processOneEvidenceVerificationJobEnqueue(workerPool);
    if (result.status === "idle") break;
    if (result.status === "enqueued" && result.eventId === expectedEventId) return result.jobId;
  }
  throw new Error("Expected verification event was not enqueued.");
}

async function claimExpected(expectedJobId: string, leaseSeconds = 30): Promise<EvidenceVerificationClaim> {
  for (let index = 0; index < 500; index += 1) {
    const result = await claimNextEvidenceVerificationJob(workerPool, leaseSeconds);
    if (result.status === "idle") break;
    if (result.status === "claimed" && result.claim.jobId === expectedJobId) return result.claim;
    if (result.status === "claimed") {
      await settleEvidenceVerificationSuccess(workerPool, result.claim, {
        objectState: "present",
        checksumSha256: result.claim.storedChecksumSha256,
        byteSize: result.claim.storedByteSize,
        detectedMediaType: result.claim.storedMediaType
      });
    }
  }
  throw new Error("Expected verification job was not claimed.");
}

async function supersedeEvidenceHeadForTest(
  selected: Fixture,
  evidenceId: string,
  objectVersion = 2
): Promise<void> {
  const client = await inspectorPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query(
      `INSERT INTO bm.evidence_object_versions
        (tenant_id, evidence_id, object_version, original_filename, media_type, byte_size,
         checksum_sha256, storage_provider, storage_key, created_by_actor_id)
       SELECT declaration.tenant_id, declaration.evidence_id, $3, declaration.original_filename,
              declaration.declared_media_type, declaration.declared_byte_size,
              declaration.declared_checksum_sha256, 'local-test', $4, declaration.created_by_actor_id
         FROM bm.evidence_intake_declarations declaration
        WHERE declaration.tenant_id=$1 AND declaration.evidence_id=$2`,
      [selected.tenantId, evidenceId, objectVersion, canonicalKey(selected, evidenceId, objectVersion)]
    );
    await client.query(
      `UPDATE bm.evidence_objects
          SET current_object_version=$3, status='quarantined', version=version+1
        WHERE tenant_id=$1 AND id=$2`,
      [selected.tenantId, evidenceId, objectVersion]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

interface AuthoritativeVerificationFixture {
  readonly evidenceId: string;
  readonly operationId: string;
  readonly aggregateVersion: number;
  readonly commandKey: string;
  readonly eventId: string;
  readonly auditId: string;
}

async function insertVerificationDelivery(
  selected: Fixture,
  authority: AuthoritativeVerificationFixture,
  versionJson: string,
  extraPayload = "",
  eventType = "internal.evidence.verify.v2",
  schemaVersion = 2,
  aggregateVersion = authority.aggregateVersion
): Promise<string> {
  const eventId = authority.eventId;
  const payload = `{"evidence_id":"${authority.evidenceId}","evidence_object_version":${versionJson}${extraPayload}}`;
  const client = await inspectorPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query(
      `INSERT INTO bm.outbox_events
        (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,
         event_type,schema_version,payload)
       VALUES ($1,$2,$3,'evidence',$4,$5,$6,$7,$8::jsonb)`,
      [selected.tenantId, eventId, selected.locationId, authority.evidenceId,
        aggregateVersion, eventType, schemaVersion, payload]
    );
    await client.query(
      `INSERT INTO bm.outbox_deliveries (tenant_id,event_id,consumer)
       VALUES ($1,$2,'evidence-verify-job-enqueuer')`,
      [selected.tenantId, eventId]
    );
    await client.query("COMMIT");
    return eventId;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function quarantineVerificationDeliveryForUpgradeProbe(
  selected: Fixture,
  eventId: string
): Promise<void> {
  const client = await inspectorPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query(
      `UPDATE bm.outbox_deliveries
          SET status='quarantined',attempt_count=1,
              failed_at=transaction_timestamp(),quarantined_at=transaction_timestamp(),
              last_error='Unsupported or malformed evidence verification event.'
        WHERE tenant_id=$1 AND event_id=$2
          AND consumer='evidence-verify-job-enqueuer' AND status='pending'`,
      [selected.tenantId, eventId]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function insertAuthoritativeVerificationFixture(
  selected: Fixture,
  objectVersion: number,
  aggregateVersion = 1
): Promise<AuthoritativeVerificationFixture> {
  const evidenceId = randomUUID();
  const operationId = randomUUID();
  const commandKey = randomUUID();
  const eventId = randomUUID();
  const auditId = randomUUID();
  const storageKey = canonicalKey(selected, evidenceId, objectVersion);
  const client = await inspectorPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query(
      `INSERT INTO bm.evidence_objects
        (tenant_id,id,location_id,purpose,source_kind,sensitivity,status,
          current_object_version,created_by_actor_id,version)
       VALUES ($1,$2,$3,'pos_report','manual_upload','operational','quarantined',$4,$5,$6)`,
      [selected.tenantId, evidenceId, selected.locationId, objectVersion, selected.ownerId,
        aggregateVersion]
    );
    await client.query(
      `INSERT INTO bm.evidence_object_versions
        (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,
         checksum_sha256,storage_provider,storage_key,created_by_actor_id)
       VALUES ($1,$2,$3,'boundary.pdf','application/pdf',5,$4,'local-test',$5,$6)`,
      [selected.tenantId, evidenceId, objectVersion, checksum, storageKey, selected.ownerId]
    );
    await client.query(
      `INSERT INTO bm.evidence_intake_declarations
        (tenant_id,evidence_id,original_filename,declared_media_type,declared_byte_size,
         declared_checksum_sha256,created_by_actor_id)
       VALUES ($1,$2,'boundary.pdf','application/pdf',5,$3,$4)`,
      [selected.tenantId, evidenceId, checksum, selected.ownerId]
    );
    await client.query(
      `INSERT INTO bm.idempotency_records
        (tenant_id,actor_id,operation,idempotency_key,request_hash,status,response,completed_at)
       VALUES (
         $1,$2,'evidence.commit_content',$3,
         bm.evidence_command_hash(jsonb_build_object(
           'evidence_id',$4::uuid::text,
           'expected_evidence_version',1,
           'object_version',$5::integer,
           'actual_media_type','application/pdf',
           'actual_byte_size',5::bigint,
           'actual_checksum_sha256',$6::text,
           'storage_provider','local-test',
           'storage_key',$7::text,
           'provider_object_version',NULL
         )),
         'completed',jsonb_build_object(
           'evidence_id',$4::uuid,
           'evidence_version',$8::integer,
           'object_version',$5::integer,
           'status','quarantined',
           'operation_id',$9::uuid,
           'audit_id',$10::uuid,
           'outbox_event_id',$11::uuid
         ),transaction_timestamp()
       )`,
      [selected.tenantId, selected.ownerId, commandKey, evidenceId, objectVersion,
        checksum, storageKey, aggregateVersion, operationId, auditId, eventId]
    );
    await client.query(
      `INSERT INTO bm.evidence_async_operations
        (tenant_id,id,location_id,evidence_id,evidence_object_version,evidence_metadata_version,
         requested_by_actor_id,command_operation,command_idempotency_key)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'evidence.commit_content',$8)`,
      [selected.tenantId, operationId, selected.locationId, evidenceId, objectVersion,
        aggregateVersion, selected.ownerId, commandKey]
    );
    await client.query("COMMIT");
    return { evidenceId, operationId, aggregateVersion, commandKey, eventId, auditId };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function insertCanonicalVerificationDelivery(
  selected: Fixture,
  objectVersion: number
): Promise<AuthoritativeVerificationFixture & { readonly eventId: string }> {
  const authority = await insertAuthoritativeVerificationFixture(selected, objectVersion);
  const eventId = await insertVerificationDelivery(
    selected,
    authority,
    JSON.stringify(objectVersion.toString())
  );
  return { ...authority, eventId };
}

async function createSupportGrant(
  selected: Fixture,
  administratorId: string,
  mode: "READ_ONLY" | "FULL",
  options: { readonly startsAt?: Date; readonly endsAt?: Date; readonly locations?: readonly string[] } = {}
): Promise<string> {
  const grantId = await requestSupportGrant(pool, {
    tenantId: selected.tenantId,
    administratorUserId: administratorId,
    mode,
    locations: options.locations ?? [selected.locationId],
    features: ["evidence"],
    actions: mode === "READ_ONLY" ? ["view"] : ["view", "create", "edit"],
    fields: ["evidence"],
    startsAt: options.startsAt ?? new Date(Date.now() - 60_000),
    endsAt: options.endsAt ?? new Date(Date.now() + 3_600_000),
    idempotencyKey: randomUUID()
  });
  await approveSupportGrant(pool, {
    tenantId: selected.tenantId,
    grantId,
    ownerUserId: selected.ownerId,
    authMethod: "passkey",
    expectedVersion: 1,
    idempotencyKey: randomUUID()
  });
  return grantId;
}

beforeAll(async () => {
  tenantA = await fixture("a");
  tenantB = await fixture("b");
  partnerId = randomUUID();
  managerId = randomUUID();
  employeeId = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.users (id, name, email, email_verified, status) VALUES
      ($1, 'Synthetic evidence partner', $4, true, 'active'),
      ($2, 'Synthetic evidence manager', $5, true, 'active'),
      ($3, 'Synthetic evidence employee', $6, true, 'active')`,
    [partnerId, managerId, employeeId, `partner-${partnerId}@example.invalid`,
      `manager-${managerId}@example.invalid`, `employee-${employeeId}@example.invalid`]
  );
  await addTenantMembership(pool, {
    tenantId: tenantA.tenantId, actorUserId: tenantA.ownerId, subjectUserId: partnerId,
    role: "partner", idempotencyKey: randomUUID()
  });
  const managerMembership = await addTenantMembership(pool, {
    tenantId: tenantA.tenantId, actorUserId: tenantA.ownerId, subjectUserId: managerId,
    role: "manager", idempotencyKey: randomUUID()
  });
  const employeeMembership = await addTenantMembership(pool, {
    tenantId: tenantA.tenantId, actorUserId: tenantA.ownerId, subjectUserId: employeeId,
    role: "employee", idempotencyKey: randomUUID()
  });
  await assignLocation(pool, {
    tenantId: tenantA.tenantId, actorUserId: tenantA.ownerId, membershipId: managerMembership,
    locationId: tenantA.locationId, role: "manager", activeFrom: "2026-01-01",
    idempotencyKey: randomUUID()
  });
  await assignLocation(pool, {
    tenantId: tenantA.tenantId, actorUserId: tenantA.ownerId, membershipId: employeeMembership,
    locationId: tenantA.locationId, role: "employee", activeFrom: "2026-01-01",
    idempotencyKey: randomUUID()
  });
  for (const [subjectMembershipId, actions] of [
    [managerMembership, ["view", "create", "edit"]],
    [employeeMembership, ["view", "create", "edit"]]
  ] as const) {
    await delegatePermission(pool, {
      tenantId: tenantA.tenantId,
      actorUserId: tenantA.ownerId,
      subjectMembershipId,
      grant: {
        locationId: tenantA.locationId,
        feature: "evidence",
        actions,
        fields: ["evidence"],
        canDelegate: false
      },
      idempotencyKey: randomUUID()
    });
  }
});

beforeEach(drainVerificationWork);

afterAll(async () => {
  await Promise.all([pool.end(), workerPool.end(), inspectorPool.end()]);
});

describe("BM-008 Foundation intake, immutable content, and replay", () => {
  it("starts authorized intake and persists its exact immutable declaration", async () => {
    const input = intakeInput(tenantA);
    const result = await startEvidenceIntake(pool, input);
    expect(result).toMatchObject({ version: 1, state: "awaiting_content" });
    const declaration = await withPolicyTransaction(
      pool,
      { actorId: tenantA.ownerId, tenantId: tenantA.tenantId },
      (client) => client.query(
        `SELECT object.status, object.current_object_version, declaration.original_filename,
                declaration.declared_media_type, declaration.declared_byte_size::int,
                declaration.declared_checksum_sha256, declaration.created_by_actor_id
           FROM bm.evidence_objects object
           JOIN bm.evidence_intake_declarations declaration
             ON declaration.tenant_id = object.tenant_id AND declaration.evidence_id = object.id
          WHERE object.id = $1`,
        [result.id]
      )
    );
    expect(declaration.rows).toEqual([{
      status: "awaiting_content",
      current_object_version: null,
      original_filename: input.originalFilename,
      declared_media_type: input.declaredMediaType,
      declared_byte_size: input.declaredByteSize,
      declared_checksum_sha256: input.declaredChecksumSha256,
      created_by_actor_id: tenantA.ownerId
    }]);
    await expect(inspectorPool.query(
      "UPDATE bm.evidence_intake_declarations SET original_filename = 'changed.pdf' WHERE evidence_id = $1",
      [result.id]
    )).rejects.toThrow(/immutable/u);
  });

  it("converges identical intake replay and conflicts on a changed canonical command", async () => {
    const input = intakeInput(tenantA);
    const first = await startEvidenceIntake(pool, input);
    await expect(startEvidenceIntake(pool, input)).resolves.toEqual(first);
    await expect(startEvidenceIntake(pool, { ...input, declaredByteSize: 6 }))
      .rejects.toThrow(/conflicts with a different evidence command/u);
    expect((await inspectorPool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM bm.evidence_objects WHERE tenant_id = $1 AND id = $2`,
      [tenantA.tenantId, first.id]
    )).rows[0]?.count).toBe(1);
  });

  it("fails cross-tenant, employee, and platform-admin-without-grant intake", async () => {
    await expect(startEvidenceIntake(pool, intakeInput(tenantA, {
      tenantId: tenantB.tenantId,
      actorId: tenantB.ownerId
    }))).rejects.toThrow(/not authorized/u);
    await expect(startEvidenceIntake(pool, intakeInput(tenantA, { actorId: employeeId })))
      .rejects.toThrow(/not authorized/u);
    const administratorId = randomUUID();
    await pool.query(
      `INSERT INTO bm_auth.users (id,name,email,email_verified,status)
       VALUES ($1,'Synthetic ungranted administrator',$2,true,'active')`,
      [administratorId, `ungranted-${administratorId}@example.invalid`]
    );
    await pool.query(
      "INSERT INTO bm_auth.platform_administrators (user_id, status) VALUES ($1, 'active')",
      [administratorId]
    );
    await expect(startEvidenceIntake(pool, intakeInput(tenantA, { actorId: administratorId })))
      .rejects.toThrow(/not authorized/u);
  });

  it("permits partner and explicitly delegated manager, but denies the manager at another location", async () => {
    await expect(startEvidenceIntake(pool, intakeInput(tenantA, { actorId: partnerId })))
      .resolves.toMatchObject({ state: "awaiting_content" });
    await expect(startEvidenceIntake(pool, intakeInput(tenantA, { actorId: managerId })))
      .resolves.toMatchObject({ state: "awaiting_content" });
    await expect(startEvidenceIntake(pool, intakeInput(tenantA, {
      actorId: managerId,
      locationId: tenantA.otherLocationId
    }))).rejects.toThrow(/not authorized/u);
  });

  it("commits one immutable version, advances the head, and atomically audits/enqueues once", async () => {
    const intake = await start(tenantA);
    const commandKey = randomUUID();
    const first = await commit(tenantA, intake.id, { idempotencyKey: commandKey });
    expect(first).toMatchObject({
      evidence_id: intake.id, evidence_version: 2, object_version: 1, status: "quarantined"
    });
    await expect(commit(tenantA, intake.id, { idempotencyKey: commandKey })).resolves.toEqual(first);
    await expect(commit(tenantA, intake.id, {
      idempotencyKey: commandKey,
      providerObjectVersion: "changed-command"
    })).rejects.toThrow(/conflicts with a different evidence command/u);
    const counts = await inspectorPool.query(
      `SELECT
        (SELECT count(*)::int FROM bm.evidence_object_versions WHERE tenant_id=$1 AND evidence_id=$2) AS versions,
        (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1 AND record_id=$2
          AND action='evidence.content_committed') AS audits,
        (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2
          AND event_type='internal.evidence.verify.v2' AND schema_version=2
          AND jsonb_typeof(payload->'evidence_object_version')='string'
          AND payload->>'evidence_object_version'='1') AS outbox,
        (SELECT count(*)::int FROM bm.evidence_async_operations WHERE tenant_id=$1 AND evidence_id=$2) AS operations,
        (SELECT current_object_version FROM bm.evidence_objects WHERE tenant_id=$1 AND id=$2) AS head`,
      [tenantA.tenantId, intake.id]
    );
    expect(counts.rows[0]).toEqual({ versions: 1, audits: 1, outbox: 1, operations: 1, head: 1 });
    await expect(inspectorPool.query(
      "UPDATE bm.evidence_object_versions SET byte_size=6 WHERE tenant_id=$1 AND evidence_id=$2",
      [tenantA.tenantId, intake.id]
    )).rejects.toThrow(/immutable/u);
  });

  it("rejects a successive head while current verification is active without partial command state", async () => {
    const intake = await start(tenantA);
    await commit(tenantA, intake.id);
    const secondCommandKey = randomUUID();
    await expect(commit(tenantA, intake.id, {
      expectedEvidenceVersion: 2,
      objectVersion: 2,
      storageKey: canonicalKey(tenantA, intake.id, 2),
      idempotencyKey: secondCommandKey
    })).rejects.toThrow(/verification is still active/u);
    const state = await inspectorPool.query(
      `SELECT
        (SELECT count(*)::int FROM bm.evidence_object_versions WHERE tenant_id=$1 AND evidence_id=$2) AS versions,
        (SELECT count(*)::int FROM bm.evidence_async_operations WHERE tenant_id=$1 AND evidence_id=$2) AS operations,
        (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2
          AND event_type='internal.evidence.verify.v2') AS events,
        (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1 AND record_id=$2
          AND action='evidence.content_committed') AS audits,
        (SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1 AND actor_id=$3
          AND operation='evidence.commit_content' AND idempotency_key=$4) AS rejected_idempotency,
        (SELECT current_object_version FROM bm.evidence_objects WHERE tenant_id=$1 AND id=$2) AS head`,
      [tenantA.tenantId, intake.id, tenantA.ownerId, secondCommandKey]
    );
    expect(state.rows[0]).toEqual({
      versions: 1, operations: 1, events: 1, audits: 1, rejected_idempotency: 0, head: 1
    });
  });

  it("serializes terminal verification racing a new head and permits the deterministic retry", async () => {
    const intake = await start(tenantA);
    const first = await commit(tenantA, intake.id);
    const claim = await claimExpected(await enqueueExpected(first.outbox_event_id));
    const secondCommandKey = randomUUID();
    const raced = await Promise.allSettled([
      settleEvidenceVerificationSuccess(workerPool, claim, {
        objectState: "present", checksumSha256: checksum, byteSize: 5,
        detectedMediaType: "application/pdf"
      }),
      commit(tenantA, intake.id, {
        expectedEvidenceVersion: 2,
        objectVersion: 2,
        storageKey: canonicalKey(tenantA, intake.id, 2),
        idempotencyKey: secondCommandKey
      })
    ]);
    expect(raced[0].status).toBe("fulfilled");
    expect(raced[1].status).toBe("rejected");
    await expect(commit(tenantA, intake.id, {
      expectedEvidenceVersion: 2,
      objectVersion: 2,
      storageKey: canonicalKey(tenantA, intake.id, 2),
      idempotencyKey: randomUUID()
    })).rejects.toThrow(/metadata version conflict/u);
    await expect(commit(tenantA, intake.id, {
      expectedEvidenceVersion: 3,
      objectVersion: 3,
      storageKey: canonicalKey(tenantA, intake.id, 3),
      idempotencyKey: randomUUID()
    })).rejects.toThrow(/advance the current head by one/u);
    const second = await commit(tenantA, intake.id, {
      expectedEvidenceVersion: 3,
      objectVersion: 2,
      storageKey: canonicalKey(tenantA, intake.id, 2),
      idempotencyKey: secondCommandKey
    });
    expect(second).toMatchObject({ evidence_version: 4, object_version: 2, status: "quarantined" });
    expect((await inspectorPool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM bm.evidence_async_operations
        WHERE tenant_id=$1 AND evidence_id=$2`,
      [tenantA.tenantId, intake.id]
    )).rows[0]?.count).toBe(2);
  });

  it("rolls back changed bytes without a partial version, content audit, outbox, or operation", async () => {
    const intake = await start(tenantA);
    await expect(commit(tenantA, intake.id, { actualChecksumSha256: "b".repeat(64) }))
      .rejects.toThrow(/does not match/u);
    const counts = await inspectorPool.query(
      `SELECT
        (SELECT count(*)::int FROM bm.evidence_object_versions WHERE tenant_id=$1 AND evidence_id=$2) AS versions,
        (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1 AND record_id=$2
          AND action='evidence.content_committed') AS audits,
        (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2) AS outbox,
        (SELECT count(*)::int FROM bm.evidence_async_operations WHERE tenant_id=$1 AND evidence_id=$2) AS operations,
        (SELECT status FROM bm.evidence_objects WHERE tenant_id=$1 AND id=$2) AS status`,
      [tenantA.tenantId, intake.id]
    );
    expect(counts.rows[0]).toEqual({ versions: 0, audits: 0, outbox: 0, operations: 0, status: "awaiting_content" });
  });

  it("keeps duplicate candidates tenant-local and records bounded orphan reconciliation", async () => {
    const duplicateChecksum = "d".repeat(64);
    const [first, second, foreign] = await Promise.all([
      start(tenantA, { declaredChecksumSha256: duplicateChecksum }),
      start(tenantA, { declaredChecksumSha256: duplicateChecksum }),
      start(tenantB, { declaredChecksumSha256: duplicateChecksum })
    ]);
    await Promise.all([
      commit(tenantA, first.id, { actualChecksumSha256: duplicateChecksum }),
      commit(tenantA, second.id, { actualChecksumSha256: duplicateChecksum }),
      commit(tenantB, foreign.id, { actualChecksumSha256: duplicateChecksum })
    ]);
    const candidates = await findEvidenceDuplicateCandidates(pool, {
      tenantId: tenantA.tenantId,
      actorId: tenantA.ownerId,
      locationId: tenantA.locationId,
      checksumSha256: duplicateChecksum,
      byteSize: 5
    });
    expect(candidates.map((candidate) => candidate.evidence_id).sort())
      .toEqual([first.id, second.id].sort());

    const orphan = await start(tenantA);
    await recordEvidenceReconciliationMarker(pool, {
      tenantId: tenantA.tenantId,
      actorId: tenantA.ownerId,
      evidenceId: orphan.id,
      objectVersion: 1,
      storageProvider: "local-test",
      storageKey: canonicalKey(tenantA, orphan.id),
      observedByteSize: 5,
      observedChecksumSha256: checksum,
      idempotencyKey: randomUUID()
    });
    expect(await listEvidenceReconciliationMarkers(pool, {
      tenantId: tenantA.tenantId, actorId: tenantA.ownerId, evidenceId: orphan.id
    })).toEqual([expect.objectContaining({ disposition: "unlinked_private_object" })]);
    await commit(tenantA, orphan.id);
    expect(await listEvidenceReconciliationMarkers(pool, {
      tenantId: tenantA.tenantId, actorId: tenantA.ownerId, evidenceId: orphan.id
    })).toEqual([expect.objectContaining({ disposition: "linked" })]);
  });
});

describe("BM-008 Foundation support-aware evidence boundary", () => {
  it("allows READ_ONLY support to read exact scope but transactionally denies mutation", async () => {
    const administratorId = randomUUID();
    await pool.query(
      `INSERT INTO bm_auth.users (id,name,email,email_verified,status)
       VALUES ($1,'Synthetic read-only evidence support',$2,true,'active')`,
      [administratorId, `readonly-${administratorId}@example.invalid`]
    );
    await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorId]);
    const grantId = await createSupportGrant(tenantA, administratorId, "READ_ONLY");
    const evidence = await start(tenantA);
    const visible = await withPolicyTransaction(
      pool,
      { actorId: administratorId, tenantId: tenantA.tenantId, supportGrantId: grantId },
      (client) => client.query("SELECT id FROM bm.evidence_objects WHERE id=$1", [evidence.id])
    );
    expect(visible.rowCount).toBe(1);
    await expect(startEvidenceIntake(pool, intakeInput(tenantA, {
      actorId: administratorId, supportGrantId: grantId
    }))).rejects.toThrow(/read-only transaction|not authorized/u);
  });

  it("allows FULL support only for approved location/action/field scope with grant attribution", async () => {
    const administratorId = randomUUID();
    await pool.query(
      `INSERT INTO bm_auth.users (id,name,email,email_verified,status)
       VALUES ($1,'Synthetic full evidence support',$2,true,'active')`,
      [administratorId, `full-${administratorId}@example.invalid`]
    );
    await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorId]);
    const grantId = await createSupportGrant(tenantA, administratorId, "FULL");
    const created = await startEvidenceIntake(pool, intakeInput(tenantA, {
      actorId: administratorId, supportGrantId: grantId
    }));
    expect(created.state).toBe("awaiting_content");
    expect((await inspectorPool.query(
      "SELECT actor_kind,support_grant_id,actor_id FROM bm.audit_events WHERE record_id=$1",
      [created.id]
    )).rows).toEqual([{ actor_kind: "support", support_grant_id: grantId, actor_id: administratorId }]);
    await expect(startEvidenceIntake(pool, intakeInput(tenantA, {
      actorId: administratorId,
      supportGrantId: grantId,
      locationId: tenantA.otherLocationId
    }))).rejects.toThrow(/not authorized/u);
  });

  it("denies expired and revoked support on the next authoritative operation", async () => {
    const administratorId = randomUUID();
    await pool.query(
      `INSERT INTO bm_auth.users (id,name,email,email_verified,status)
       VALUES ($1,'Synthetic expiring evidence support',$2,true,'active')`,
      [administratorId, `expired-${administratorId}@example.invalid`]
    );
    await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorId]);
    const expired = await createSupportGrant(tenantA, administratorId, "FULL", {
      startsAt: new Date(Date.now() - 7_200_000),
      endsAt: new Date(Date.now() - 3_600_000)
    });
    await expect(startEvidenceIntake(pool, intakeInput(tenantA, {
      actorId: administratorId, supportGrantId: expired
    }))).rejects.toThrow(/not active/u);

    const revoked = await createSupportGrant(tenantA, administratorId, "FULL");
    await revokeSupportGrant(pool, {
      tenantId: tenantA.tenantId,
      grantId: revoked,
      ownerUserId: tenantA.ownerId,
      expectedVersion: 2,
      idempotencyKey: randomUUID()
    });
    await expect(startEvidenceIntake(pool, intakeInput(tenantA, {
      actorId: administratorId, supportGrantId: revoked
    }))).rejects.toThrow(/not active/u);
  });
});

describe("BM-008 Foundation real verification queue", () => {
  it("claims fixed bounded work and settles clean atomically with operation/public event", async () => {
    const intake = await start(tenantA);
    const committed = await commit(tenantA, intake.id);
    const jobId = await enqueueExpected(committed.outbox_event_id);
    const claim = await claimExpected(jobId);
    expect(claim).toMatchObject({
      tenantId: tenantA.tenantId,
      evidenceId: intake.id,
      evidenceObjectVersion: 1,
      evidenceMetadataVersion: 2,
      operationId: committed.operation_id,
      payload: { evidence_id: intake.id, evidence_object_version: 1 },
      workerPrincipal: "bm_test_worker_runtime"
    });
    expect(JSON.stringify(claim.payload)).not.toMatch(/bytes|path|token|tenant|handler/iu);
    const settled = await settleEvidenceVerificationSuccess(workerPool, claim, {
      objectState: "present",
      checksumSha256: checksum,
      byteSize: 5,
      detectedMediaType: "application/pdf"
    });
    expect(settled).toMatchObject({ status: "clean", evidence_id: intake.id, evidence_version: 3 });
    await expect(getEvidenceOperation(pool, {
      tenantId: tenantA.tenantId,
      actorId: tenantA.ownerId,
      operationId: committed.operation_id
    })).resolves.toMatchObject({ state: "succeeded", error_code: null });
    const state = await inspectorPool.query(
      `SELECT
        (SELECT status FROM bm.evidence_objects WHERE tenant_id=$1 AND id=$2) AS evidence_status,
        (SELECT status FROM bm.durable_jobs WHERE tenant_id=$1 AND id=$3) AS job_status,
        (SELECT count(*)::int FROM bm.consumer_effects WHERE tenant_id=$1 AND event_id=$4
          AND consumer='evidence-verify-worker') AS effects,
        (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2
          AND event_type='evidence.accepted.v1') AS public_events`,
      [tenantA.tenantId, intake.id, jobId, committed.outbox_event_id]
    );
    expect(state.rows[0]).toEqual({ evidence_status: "clean", job_status: "succeeded", effects: 1, public_events: 1 });
  });

  it.each([
    { observation: { objectState: "missing" as const }, status: "rejected", error: "OBJECT_MISSING" },
    {
      observation: { objectState: "present" as const, checksumSha256: "b".repeat(64), byteSize: 5,
        detectedMediaType: "application/pdf" },
      status: "rejected", error: "CONTENT_INTEGRITY_MISMATCH"
    },
    {
      observation: { objectState: "present" as const, checksumSha256: checksum, byteSize: 5,
        detectedMediaType: "image/png" },
      status: "quarantined", error: "MEDIA_TYPE_MISMATCH"
    }
  ])("derives reviewed non-clean outcome for $error", async ({ observation, status, error }) => {
    const intake = await start(tenantA);
    const committed = await commit(tenantA, intake.id);
    const claim = await claimExpected(await enqueueExpected(committed.outbox_event_id));
    await expect(settleEvidenceVerificationSuccess(workerPool, claim, observation))
      .resolves.toMatchObject({ status });
    await expect(getEvidenceOperation(pool, {
      tenantId: tenantA.tenantId,
      actorId: tenantA.ownerId,
      operationId: committed.operation_id
    })).resolves.toMatchObject({ error_code: error });
  });

  it("rotates an expired crash lease and rejects the stale capability", async () => {
    const intake = await start(tenantA);
    const committed = await commit(tenantA, intake.id);
    const jobId = await enqueueExpected(committed.outbox_event_id);
    const stale = await claimExpected(jobId, 1);
    await delay(1_100);
    await expect(settleEvidenceVerificationSuccess(workerPool, stale, {
      objectState: "present", checksumSha256: checksum, byteSize: 5,
      detectedMediaType: "application/pdf"
    })).rejects.toBeInstanceOf(StaleJobLeaseError);
    const replacement = await claimExpected(jobId);
    expect(replacement.leaseToken).not.toBe(stale.leaseToken);
    expect(replacement.attemptNumber).toBe(stale.attemptNumber + 1);
    await expect(settleEvidenceVerificationSuccess(workerPool, replacement, {
      objectState: "present", checksumSha256: checksum, byteSize: 5,
      detectedMediaType: "application/pdf"
    })).resolves.toMatchObject({ status: "clean" });
  });

  it("bounds handler retries and settles the operation terminally without changing evidence", async () => {
    const intake = await start(tenantA);
    const committed = await commit(tenantA, intake.id);
    const jobId = await enqueueExpected(committed.outbox_event_id);
    const outcomes: string[] = [];
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const claim = await claimExpected(jobId);
      outcomes.push(await settleEvidenceVerificationFailure(workerPool, claim, "Synthetic handler failure"));
      if (attempt < 3) {
        await delay(attempt === 1 ? 1_100 : 2_100);
      }
    }
    expect(outcomes).toEqual(["retryable", "retryable", "quarantined"]);
    const terminal = await inspectorPool.query(
      `SELECT
        (SELECT status FROM bm.evidence_objects WHERE tenant_id=$1 AND id=$2) AS evidence_status,
        (SELECT status FROM bm.durable_jobs WHERE tenant_id=$1 AND id=$3) AS job_status,
        (SELECT state FROM bm.evidence_async_operations WHERE tenant_id=$1 AND id=$4) AS operation_state,
        (SELECT error_code FROM bm.evidence_async_operations WHERE tenant_id=$1 AND id=$4) AS operation_error,
        (SELECT array_agg(outcome ORDER BY attempt_number) FROM bm.job_attempts
          WHERE tenant_id=$1 AND job_id=$3) AS attempt_outcomes,
        (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1 AND record_id=$2
          AND action='evidence.verification_failed') AS failure_audits`,
      [tenantA.tenantId, intake.id, jobId, committed.operation_id]
    );
    expect(terminal.rows[0]).toEqual({
      evidence_status: "quarantined",
      job_status: "quarantined",
      operation_state: "failed",
      operation_error: "HANDLER_FAILED",
      attempt_outcomes: ["retryable", "retryable", "quarantined"],
      failure_audits: 1
    });
  });

  it("converges duplicate event delivery on one job without duplicate authoritative effects", async () => {
    const intake = await start(tenantA);
    const committed = await commit(tenantA, intake.id);
    const firstJobId = await enqueueExpected(committed.outbox_event_id);
    await inspectorPool.query(
      `UPDATE bm.outbox_deliveries
          SET status='pending', attempt_count=0, processed_at=NULL, available_at=transaction_timestamp()
        WHERE tenant_id=$1 AND event_id=$2 AND consumer='evidence-verify-job-enqueuer'`,
      [tenantA.tenantId, committed.outbox_event_id]
    );
    await expect(processOneEvidenceVerificationJobEnqueue(workerPool)).resolves.toMatchObject({
      status: "enqueued", eventId: committed.outbox_event_id, jobId: firstJobId
    });
    const counts = await inspectorPool.query(
      `SELECT
        (SELECT count(*)::int FROM bm.durable_jobs WHERE tenant_id=$1 AND source_outbox_event_id=$2
          AND consumer='evidence-verify-worker') AS jobs,
        (SELECT count(*)::int FROM bm.job_enqueue_receipts WHERE tenant_id=$1 AND outbox_event_id=$2
          AND consumer='evidence-verify-job-enqueuer') AS receipts,
        (SELECT count(*)::int FROM bm.consumer_effects WHERE tenant_id=$1 AND event_id=$2
          AND consumer='evidence-verify-job-enqueuer') AS effects`,
      [tenantA.tenantId, committed.outbox_event_id]
    );
    expect(counts.rows[0]).toEqual({ jobs: 1, receipts: 1, effects: 1 });
  });

  it("retires an earliest stale pending job and concurrently claims later cross-tenant work once", async () => {
    const staleIntake = await start(tenantA);
    const staleCommit = await commit(tenantA, staleIntake.id);
    const staleJobId = await enqueueExpected(staleCommit.outbox_event_id);
    await supersedeEvidenceHeadForTest(tenantA, staleIntake.id);
    await delay(5);
    const validIntake = await start(tenantB);
    const validCommit = await commit(tenantB, validIntake.id);
    const validJobId = await enqueueExpected(validCommit.outbox_event_id);

    const results = await Promise.all([
      claimNextEvidenceVerificationJob(workerPool),
      claimNextEvidenceVerificationJob(workerPool)
    ]);
    const claims = results.filter((result) => result.status === "claimed");
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ status: "claimed", claim: { jobId: validJobId } });
    if (claims[0]?.status !== "claimed") throw new Error("Expected valid cross-tenant work to claim.");
    await settleEvidenceVerificationSuccess(workerPool, claims[0].claim, {
      objectState: "present", checksumSha256: checksum, byteSize: 5,
      detectedMediaType: "application/pdf"
    });
    const retired = await inspectorPool.query(
      `SELECT job.status,job.attempt_count,job.last_error_code,job.lease_token,
              operation.state AS operation_state,operation.error_code AS operation_error,
              evidence.current_object_version AS head,evidence.status AS evidence_status,
              (SELECT array_agg(attempt.outcome ORDER BY attempt.attempt_number)
                 FROM bm.job_attempts attempt
                WHERE attempt.tenant_id=job.tenant_id AND attempt.job_id=job.id) AS outcomes,
              (SELECT count(*)::int FROM bm.consumer_effects effect
                WHERE effect.tenant_id=job.tenant_id
                  AND effect.event_id=job.source_outbox_event_id
                  AND effect.consumer='evidence-verify-worker') AS effects,
              (SELECT count(*)::int FROM bm.outbox_events event
                  WHERE event.tenant_id=job.tenant_id AND event.aggregate_id=job.evidence_id
                    AND event.event_type='evidence.accepted.v1') AS accepted_events
         FROM bm.durable_jobs job
         JOIN bm.evidence_async_operations operation
           ON operation.tenant_id=job.tenant_id AND operation.id=job.operation_id
         JOIN bm.evidence_objects evidence
           ON evidence.tenant_id=job.tenant_id AND evidence.id=job.evidence_id
        WHERE job.tenant_id=$1 AND job.id=$2`,
      [tenantA.tenantId, staleJobId]
    );
    expect(retired.rows[0]).toEqual({
      status: "quarantined", attempt_count: 1,
      last_error_code: "VERIFICATION_SUPERSEDED", lease_token: null,
      operation_state: "failed", operation_error: "VERIFICATION_SUPERSEDED",
      head: 2, evidence_status: "quarantined", outcomes: ["quarantined"],
      effects: 0, accepted_events: 0
    });
  });

  it("retires stale retryable work without rewriting its completed attempt history", async () => {
    const intake = await start(tenantA);
    const committed = await commit(tenantA, intake.id);
    const jobId = await enqueueExpected(committed.outbox_event_id);
    const claim = await claimExpected(jobId);
    await expect(settleEvidenceVerificationFailure(workerPool, claim, "Synthetic retry before supersession"))
      .resolves.toBe("retryable");
    await expect(commit(tenantA, intake.id, {
      expectedEvidenceVersion: 2,
      objectVersion: 2,
      storageKey: canonicalKey(tenantA, intake.id, 2),
      idempotencyKey: randomUUID()
    })).rejects.toThrow(/verification is still active/u);
    await supersedeEvidenceHeadForTest(tenantA, intake.id);
    await delay(1_100);
    await expect(claimNextEvidenceVerificationJob(workerPool)).resolves.toMatchObject({
      status: "quarantined", jobId,
      error: "Evidence verification was superseded by authoritative evidence state."
    });
    const state = await inspectorPool.query(
      `SELECT job.status,job.attempt_count,job.last_error_code,operation.state AS operation_state,
              operation.error_code AS operation_error,
              array_agg(attempt.outcome ORDER BY attempt.attempt_number) AS outcomes
         FROM bm.durable_jobs job
         JOIN bm.evidence_async_operations operation
           ON operation.tenant_id=job.tenant_id AND operation.id=job.operation_id
         JOIN bm.job_attempts attempt
           ON attempt.tenant_id=job.tenant_id AND attempt.job_id=job.id
        WHERE job.tenant_id=$1 AND job.id=$2
        GROUP BY job.status,job.attempt_count,job.last_error_code,operation.state,operation.error_code`,
      [tenantA.tenantId, jobId]
    );
    expect(state.rows[0]).toEqual({
      status: "quarantined", attempt_count: 1,
      last_error_code: "VERIFICATION_SUPERSEDED", operation_state: "failed",
      operation_error: "VERIFICATION_SUPERSEDED", outcomes: ["retryable"]
    });
  });

  it("retires stale expired-running work, closes its attempt, and invalidates its capability", async () => {
    const intake = await start(tenantA);
    const committed = await commit(tenantA, intake.id);
    const jobId = await enqueueExpected(committed.outbox_event_id);
    const staleClaim = await claimExpected(jobId, 1);
    await supersedeEvidenceHeadForTest(tenantA, intake.id);
    await delay(1_100);
    await expect(claimNextEvidenceVerificationJob(workerPool)).resolves.toMatchObject({
      status: "quarantined", jobId,
      error: "Evidence verification was superseded by authoritative evidence state."
    });
    await expect(settleEvidenceVerificationSuccess(workerPool, staleClaim, {
      objectState: "present", checksumSha256: checksum, byteSize: 5,
      detectedMediaType: "application/pdf"
    })).rejects.toBeInstanceOf(StaleJobLeaseError);
    const state = await inspectorPool.query(
      `SELECT job.status,job.last_error_code,job.lease_token,job.claimed_by_service,
              attempt.outcome,attempt.error_code,operation.state AS operation_state,
              operation.error_code AS operation_error
         FROM bm.durable_jobs job
         JOIN bm.job_attempts attempt
           ON attempt.tenant_id=job.tenant_id AND attempt.job_id=job.id
         JOIN bm.evidence_async_operations operation
           ON operation.tenant_id=job.tenant_id AND operation.id=job.operation_id
        WHERE job.tenant_id=$1 AND job.id=$2`,
      [tenantA.tenantId, jobId]
    );
    expect(state.rows[0]).toEqual({
      status: "quarantined", last_error_code: "VERIFICATION_SUPERSEDED",
      lease_token: null, claimed_by_service: null,
      outcome: "quarantined", error_code: "VERIFICATION_SUPERSEDED",
      operation_state: "failed", operation_error: "VERIFICATION_SUPERSEDED"
    });
  });

  it.each([1, 42, 1_000, 2_147_483_647])(
    "accepts canonical int4 evidence object version %s",
    async (objectVersion) => {
      const bundle = await insertCanonicalVerificationDelivery(tenantA, objectVersion);
      await expect(processOneEvidenceVerificationJobEnqueue(workerPool)).resolves.toMatchObject({
        status: "enqueued", eventId: bundle.eventId
      });
      const stored = await inspectorPool.query(
        `SELECT event.event_type,event.schema_version,event.payload,
                job.job_type,job.handler_version,job.payload AS job_payload
           FROM bm.outbox_events event
           JOIN bm.durable_jobs job
             ON job.tenant_id=event.tenant_id AND job.source_outbox_event_id=event.id
          WHERE event.tenant_id=$1 AND event.id=$2`,
        [tenantA.tenantId, bundle.eventId]
      );
      expect(stored.rows[0]).toEqual({
        event_type: "internal.evidence.verify.v2",
        schema_version: 2,
        payload: { evidence_id: bundle.evidenceId, evidence_object_version: objectVersion.toString() },
        job_type: "internal.evidence.verify.v1",
        handler_version: 1,
        job_payload: { evidence_id: bundle.evidenceId, evidence_object_version: objectVersion }
      });
    }
  );

  it("recovers the exact version-1000 operation after a malformed exponent delivery", async () => {
    const authority = await insertAuthoritativeVerificationFixture(tenantA, 1_000, 2);
    const attackEventId = await insertVerificationDelivery(
      tenantA, authority, JSON.stringify("1e3")
    );
    await expect(processOneEvidenceVerificationJobEnqueue(workerPool)).resolves.toMatchObject({
      status: "quarantined", eventId: attackEventId
    });
    const replay = await commitEvidenceContent(pool, {
      tenantId: tenantA.tenantId, actorId: tenantA.ownerId,
      evidenceId: authority.evidenceId, expectedEvidenceVersion: 1,
      objectVersion: 1_000, actualMediaType: "application/pdf", actualByteSize: 5,
      actualChecksumSha256: checksum, storageProvider: "local-test",
      storageKey: canonicalKey(tenantA, authority.evidenceId, 1_000),
      idempotencyKey: authority.commandKey
    });
    expect(replay).toMatchObject({
      evidence_id: authority.evidenceId, evidence_version: 2,
      object_version: 1_000, operation_id: authority.operationId,
      outbox_event_id: attackEventId
    });

    await expect(commitEvidenceContent(pool, {
      tenantId: tenantA.tenantId, actorId: tenantA.ownerId,
      evidenceId: authority.evidenceId, expectedEvidenceVersion: 2,
      objectVersion: 1_001, actualMediaType: "application/pdf", actualByteSize: 5,
      actualChecksumSha256: checksum, storageProvider: "local-test",
      storageKey: canonicalKey(tenantA, authority.evidenceId, 1_001),
      idempotencyKey: randomUUID()
    })).rejects.toThrow(/verification is still active/u);

    const recovery = await inspectorPool.query<{
      recovery_event_id: string; malformed_payload: unknown; malformed_status: string;
      recovery_payload: unknown; recovery_status: string; operation_id: string;
      operation_state: string; operation_job_id: string | null; operations: number;
      recovery_events: number; malformed_jobs: number;
    }>(
      `SELECT recovery.id AS recovery_event_id,
              malformed.payload AS malformed_payload,
              malformed_delivery.status AS malformed_status,
              recovery.payload AS recovery_payload,
              recovery_delivery.status AS recovery_status,
              operation.id AS operation_id,operation.state AS operation_state,
              operation.job_id AS operation_job_id,
              (SELECT count(*)::int FROM bm.evidence_async_operations candidate
                WHERE candidate.tenant_id=operation.tenant_id
                  AND candidate.evidence_id=operation.evidence_id) AS operations,
              (SELECT count(*)::int FROM bm.outbox_events candidate
                WHERE candidate.tenant_id=operation.tenant_id
                  AND candidate.recovery_operation_id=operation.id) AS recovery_events,
              (SELECT count(*)::int FROM bm.durable_jobs job
                WHERE job.tenant_id=malformed.tenant_id
                  AND job.source_outbox_event_id=malformed.id) AS malformed_jobs
         FROM bm.outbox_events malformed
         JOIN bm.outbox_deliveries malformed_delivery
           ON malformed_delivery.tenant_id=malformed.tenant_id
          AND malformed_delivery.event_id=malformed.id
          AND malformed_delivery.consumer='evidence-verify-job-enqueuer'
         JOIN bm.outbox_events recovery
           ON recovery.tenant_id=malformed.tenant_id
          AND recovery.recovery_source_event_id=malformed.id
         JOIN bm.outbox_deliveries recovery_delivery
           ON recovery_delivery.tenant_id=recovery.tenant_id
          AND recovery_delivery.event_id=recovery.id
          AND recovery_delivery.consumer='evidence-verify-job-enqueuer'
         JOIN bm.evidence_async_operations operation
           ON operation.tenant_id=recovery.tenant_id
          AND operation.id=recovery.recovery_operation_id
        WHERE malformed.tenant_id=$1 AND malformed.id=$2`,
      [tenantA.tenantId, attackEventId]
    );
    expect(recovery.rows[0]).toEqual({
      recovery_event_id: expect.any(String),
      malformed_payload: {
        evidence_id: authority.evidenceId, evidence_object_version: "1e3"
      },
      malformed_status: "quarantined",
      recovery_payload: {
        evidence_id: authority.evidenceId, evidence_object_version: "1000"
      },
      recovery_status: "pending", operation_id: authority.operationId,
      operation_state: "queued", operation_job_id: null,
      operations: 1, recovery_events: 1, malformed_jobs: 0
    });

    const recoveryEventId = recovery.rows[0]?.recovery_event_id;
    if (recoveryEventId === undefined) throw new Error("Expected one canonical recovery event.");
    const validJobId = await enqueueExpected(recoveryEventId);
    const claim = await claimExpected(validJobId);
    expect(claim).toMatchObject({
      evidenceId: authority.evidenceId,
      evidenceObjectVersion: 1_000,
      operationId: authority.operationId,
      sourceOutboxEventId: recoveryEventId
    });
    await expect(settleEvidenceVerificationSuccess(workerPool, claim, {
      objectState: "present", checksumSha256: checksum, byteSize: 5,
      detectedMediaType: "application/pdf"
    })).resolves.toMatchObject({ status: "clean", evidence_id: authority.evidenceId });

    const completed = await inspectorPool.query(
      `SELECT operation.state AS operation_state,evidence.status AS evidence_status,
              (SELECT count(*)::int FROM bm.evidence_async_operations candidate
                WHERE candidate.tenant_id=operation.tenant_id
                  AND candidate.evidence_id=operation.evidence_id) AS operations,
              (SELECT count(*)::int FROM bm.outbox_events candidate
                WHERE candidate.tenant_id=operation.tenant_id
                  AND candidate.recovery_operation_id=operation.id) AS recovery_events,
              (SELECT count(*)::int FROM bm.durable_jobs job
                WHERE job.tenant_id=operation.tenant_id
                  AND job.operation_id=operation.id) AS jobs,
              (SELECT count(*)::int FROM bm.job_enqueue_receipts receipt
                WHERE receipt.tenant_id=operation.tenant_id
                  AND receipt.outbox_event_id=$3) AS receipts,
              (SELECT count(*)::int FROM bm.consumer_effects effect
                WHERE effect.tenant_id=operation.tenant_id
                  AND effect.event_id=$3) AS effects,
              (SELECT count(*)::int FROM bm.job_attempts attempt
                WHERE attempt.tenant_id=operation.tenant_id
                  AND attempt.job_id=$4) AS attempts
         FROM bm.evidence_async_operations operation
         JOIN bm.evidence_objects evidence
           ON evidence.tenant_id=operation.tenant_id AND evidence.id=operation.evidence_id
        WHERE operation.tenant_id=$1 AND operation.id=$2`,
      [tenantA.tenantId, authority.operationId, recoveryEventId, validJobId]
    );
    expect(completed.rows[0]).toEqual({
      operation_state: "succeeded", evidence_status: "clean", operations: 1,
      recovery_events: 1, jobs: 1, receipts: 1, effects: 2, attempts: 1
    });

    const next = await commitEvidenceContent(pool, {
      tenantId: tenantA.tenantId, actorId: tenantA.ownerId,
      evidenceId: authority.evidenceId, expectedEvidenceVersion: 3,
      objectVersion: 1_001, actualMediaType: "application/pdf", actualByteSize: 5,
      actualChecksumSha256: checksum, storageProvider: "local-test",
      storageKey: canonicalKey(tenantA, authority.evidenceId, 1_001),
      idempotencyKey: randomUUID()
    });
    expect(next).toMatchObject({ object_version: 1_001, status: "quarantined" });
    expect((await inspectorPool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM bm.evidence_async_operations
        WHERE tenant_id=$1 AND evidence_id=$2`,
      [tenantA.tenantId, authority.evidenceId]
    )).rows[0]?.count).toBe(2);
  });

  it("deduplicates ten two-session recovery races for the same stranded operation", async () => {
    for (let race = 0; race < 10; race += 1) {
      const authority = await insertAuthoritativeVerificationFixture(tenantA, 1_000, 2);
      const malformedEventId = await insertVerificationDelivery(
        tenantA, authority, JSON.stringify("1e3")
      );
      await quarantineVerificationDeliveryForUpgradeProbe(tenantA, malformedEventId);

      const results = await Promise.all([
        processOneEvidenceVerificationJobEnqueue(workerPool),
        processOneEvidenceVerificationJobEnqueue(workerPool)
      ]);
      expect(results.filter((result) => result.status === "enqueued")).toHaveLength(1);
      expect(results.filter((result) => result.status === "idle")).toHaveLength(1);

      const state = await inspectorPool.query<{
        event_id: string; job_id: string; recoveries: number; jobs: number;
        receipts: number; enqueue_effects: number; malformed_attempts: number;
        malformed_status: string;
      }>(
        `SELECT recovery.id AS event_id,job.id AS job_id,
                (SELECT count(*)::int FROM bm.outbox_events candidate
                  WHERE candidate.tenant_id=$1
                    AND candidate.recovery_operation_id=$2) AS recoveries,
                (SELECT count(*)::int FROM bm.durable_jobs candidate
                  WHERE candidate.tenant_id=$1 AND candidate.operation_id=$2) AS jobs,
                (SELECT count(*)::int FROM bm.job_enqueue_receipts receipt
                  WHERE receipt.tenant_id=$1 AND receipt.outbox_event_id=recovery.id) AS receipts,
                (SELECT count(*)::int FROM bm.consumer_effects effect
                  WHERE effect.tenant_id=$1 AND effect.event_id=recovery.id
                    AND effect.consumer='evidence-verify-job-enqueuer') AS enqueue_effects,
                malformed_delivery.attempt_count AS malformed_attempts,
                malformed_delivery.status AS malformed_status
           FROM bm.outbox_events recovery
           JOIN bm.durable_jobs job
             ON job.tenant_id=recovery.tenant_id
            AND job.source_outbox_event_id=recovery.id
           JOIN bm.outbox_deliveries malformed_delivery
             ON malformed_delivery.tenant_id=recovery.tenant_id
            AND malformed_delivery.event_id=recovery.recovery_source_event_id
            AND malformed_delivery.consumer='evidence-verify-job-enqueuer'
          WHERE recovery.tenant_id=$1 AND recovery.recovery_operation_id=$2`,
        [tenantA.tenantId, authority.operationId]
      );
      expect(state.rows[0]).toMatchObject({
        recoveries: 1, jobs: 1, receipts: 1, enqueue_effects: 1,
        malformed_attempts: 1, malformed_status: "quarantined"
      });
      const jobId = state.rows[0]?.job_id;
      if (jobId === undefined) throw new Error("Expected one recovery job in race.");
      const claim = await claimExpected(jobId);
      await settleEvidenceVerificationSuccess(workerPool, claim, {
        objectState: "present", checksumSha256: checksum, byteSize: 5,
        detectedMediaType: "application/pdf"
      });
      expect((await inspectorPool.query<{ state: string }>(
        `SELECT state FROM bm.evidence_async_operations
          WHERE tenant_id=$1 AND id=$2`,
        [tenantA.tenantId, authority.operationId]
      )).rows[0]?.state).toBe("succeeded");
    }
  });

  it("bounds an authoritative running operation that cannot receive recovery work", async () => {
    const authority = await insertAuthoritativeVerificationFixture(tenantA, 1_000, 2);
    const eventId = await insertVerificationDelivery(tenantA, authority, JSON.stringify("1e3"));
    const executor = await inspectorPool.connect();
    try {
      await executor.query("BEGIN");
      await executor.query("SET LOCAL ROLE bm_queue_executor");
      await executor.query(
        `UPDATE bm.evidence_async_operations
            SET state='running',version=version+1
          WHERE tenant_id=$1 AND id=$2`,
        [tenantA.tenantId, authority.operationId]
      );
      await executor.query("COMMIT");
    } catch (error) {
      await executor.query("ROLLBACK");
      throw error;
    } finally {
      executor.release();
    }
    await expect(processOneEvidenceVerificationJobEnqueue(workerPool)).resolves.toMatchObject({
      status: "quarantined", eventId
    });
    const state = await inspectorPool.query(
      `SELECT operation.state,operation.error_code,
              (SELECT count(*)::int FROM bm.outbox_events recovery
                WHERE recovery.tenant_id=operation.tenant_id
                  AND recovery.recovery_operation_id=operation.id) AS recoveries
         FROM bm.evidence_async_operations operation
        WHERE operation.tenant_id=$1 AND operation.id=$2`,
      [tenantA.tenantId, authority.operationId]
    );
    expect(state.rows[0]).toEqual({
      state: "failed", error_code: "VERIFICATION_RECOVERY_FAILED", recoveries: 0
    });
  });

  it("does not resurrect a malformed delivery for a superseded evidence head", async () => {
    const authority = await insertAuthoritativeVerificationFixture(tenantA, 1_000);
    const eventId = await insertVerificationDelivery(tenantA, authority, JSON.stringify("1e3"));
    await supersedeEvidenceHeadForTest(tenantA, authority.evidenceId, 1_001);
    await expect(processOneEvidenceVerificationJobEnqueue(workerPool)).resolves.toMatchObject({
      status: "quarantined", eventId
    });
    const state = await inspectorPool.query(
      `SELECT operation.state,operation.error_code,evidence.current_object_version,
              (SELECT count(*)::int FROM bm.outbox_events recovery
                WHERE recovery.tenant_id=operation.tenant_id
                  AND recovery.recovery_operation_id=operation.id) AS recoveries
         FROM bm.evidence_async_operations operation
         JOIN bm.evidence_objects evidence
           ON evidence.tenant_id=operation.tenant_id AND evidence.id=operation.evidence_id
        WHERE operation.tenant_id=$1 AND operation.id=$2`,
      [tenantA.tenantId, authority.operationId]
    );
    expect(state.rows[0]).toEqual({
      state: "failed", error_code: "VERIFICATION_SUPERSEDED",
      current_object_version: 1_001, recoveries: 0
    });
  });

  it("rejects raw numeric 1e3 for v2 even though JSONB normalizes it to numeric 1000", async () => {
    const authority = await insertAuthoritativeVerificationFixture(tenantA, 1_000);
    const eventId = await insertVerificationDelivery(tenantA, authority, "1e3");
    const stored = await inspectorPool.query(
      `SELECT payload->'evidence_object_version' AS version,
              jsonb_typeof(payload->'evidence_object_version') AS version_type
         FROM bm.outbox_events WHERE tenant_id=$1 AND id=$2`,
      [tenantA.tenantId, eventId]
    );
    expect(stored.rows[0]).toEqual({ version: 1000, version_type: "number" });
    await expect(processOneEvidenceVerificationJobEnqueue(workerPool)).resolves.toMatchObject({
      status: "quarantined", eventId
    });
    expect((await inspectorPool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM bm.durable_jobs
        WHERE tenant_id=$1 AND source_outbox_event_id=$2`,
      [tenantA.tenantId, eventId]
    )).rows[0]?.count).toBe(0);
    const recovery = await inspectorPool.query(
      `SELECT recovery.payload,delivery.status,operation.id AS operation_id
         FROM bm.outbox_events recovery
         JOIN bm.outbox_deliveries delivery
           ON delivery.tenant_id=recovery.tenant_id AND delivery.event_id=recovery.id
         JOIN bm.evidence_async_operations operation
           ON operation.tenant_id=recovery.tenant_id
          AND operation.id=recovery.recovery_operation_id
        WHERE recovery.tenant_id=$1 AND recovery.recovery_source_event_id=$2`,
      [tenantA.tenantId, eventId]
    );
    expect(recovery.rows).toEqual([{
      payload: { evidence_id: authority.evidenceId, evidence_object_version: "1000" },
      status: "pending", operation_id: authority.operationId
    }]);
  });

  it("quarantines the complete noncanonical string matrix without 22003 or a job", async () => {
    const invalid = [
      "0", "-1", "+1", "01", "0001", "1.0", "1.5", "1e3", "1E3",
      " 1", "1 ", "", "2147483648", "9".repeat(5_000)
    ];
    for (const value of invalid) {
      const authority = await insertAuthoritativeVerificationFixture(
        tenantA, value === "1e3" || value === "1E3" ? 1_000 : 1
      );
      const eventId = await insertVerificationDelivery(tenantA, authority, JSON.stringify(value));
      const result = await processOneEvidenceVerificationJobEnqueue(workerPool);
      expect(result).toMatchObject({ status: "quarantined", eventId });
      expect((await inspectorPool.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM bm.durable_jobs
          WHERE tenant_id=$1 AND source_outbox_event_id=$2`,
        [tenantA.tenantId, eventId]
      )).rows[0]?.count).toBe(0);
      await drainVerificationWork();
    }
  });

  it("quarantines every v2 JSON type mismatch, including normalized numeric 1000", async () => {
    const mismatches = ["1e3", "1000", "0", "-1", "1.5", "null", "true", "[1]", "{\"value\":1}"];
    for (const versionJson of mismatches) {
      const authority = await insertAuthoritativeVerificationFixture(
        tenantA, versionJson === "1e3" || versionJson === "1000" ? 1_000 : 1
      );
      const eventId = await insertVerificationDelivery(tenantA, authority, versionJson);
      await expect(processOneEvidenceVerificationJobEnqueue(workerPool)).resolves.toMatchObject({
        status: "quarantined", eventId
      });
      await drainVerificationWork();
    }
  });

  it("keeps the verification event payload closed to every forbidden authority and byte field", async () => {
    const authority = await insertAuthoritativeVerificationFixture(tenantA, 1);
    const eventId = await insertVerificationDelivery(
      tenantA, authority, JSON.stringify("1"),
      `,"tenant_id":"${tenantA.tenantId}","actor_id":"${tenantA.ownerId}",` +
      `"location":"private/path","handler":"arbitrary","worker_service":"root",` +
      `"lease_capability":"secret","filesystem_path":"C:/secret","provider_credential":"secret",` +
      `"bytes":"AAAA","base64":"AAAA","unknown":"field"`
    );
    await expect(processOneEvidenceVerificationJobEnqueue(workerPool)).resolves.toMatchObject({
      status: "quarantined", eventId
    });
  });

  it.each([
    { label: "same-tenant", validTenant: () => tenantA },
    { label: "cross-tenant", validTenant: () => tenantB }
  ])("drains an earliest malformed delivery before $label valid work", async ({ validTenant }) => {
    const malformedAuthority = await insertAuthoritativeVerificationFixture(tenantA, 1_000);
    const malformedEventId = await insertVerificationDelivery(
      tenantA, malformedAuthority, JSON.stringify("1e3")
    );
    await delay(5);
    const selected = validTenant();
    const valid = await insertCanonicalVerificationDelivery(selected, 1_000);
    await expect(processOneEvidenceVerificationJobEnqueue(workerPool)).resolves.toMatchObject({
      status: "quarantined", eventId: malformedEventId
    });
    const validEnqueue = await processOneEvidenceVerificationJobEnqueue(workerPool);
    expect(validEnqueue).toMatchObject({
      status: "enqueued", eventId: valid.eventId
    });
    if (validEnqueue.status !== "enqueued") throw new Error("Expected valid progression job.");
    const recoveryRow = await inspectorPool.query<{ id: string }>(
      `SELECT id FROM bm.outbox_events
        WHERE tenant_id=$1 AND recovery_operation_id=$2`,
      [tenantA.tenantId, malformedAuthority.operationId]
    );
    const recoveryEventId = recoveryRow.rows[0]?.id;
    if (recoveryEventId === undefined) throw new Error("Expected same-operation recovery work.");
    const recoveryJobId = await enqueueExpected(recoveryEventId);
    for (const jobId of [validEnqueue.jobId, recoveryJobId]) {
      const claim = await claimExpected(jobId);
      await settleEvidenceVerificationSuccess(workerPool, claim, {
        objectState: "present", checksumSha256: checksum, byteSize: 5,
        detectedMediaType: "application/pdf"
      });
    }
    const malformed = await inspectorPool.query(
      `SELECT delivery.status,delivery.attempt_count,
              (SELECT count(*)::int FROM bm.durable_jobs job
                WHERE job.tenant_id=delivery.tenant_id
                  AND job.source_outbox_event_id=delivery.event_id) AS jobs
         FROM bm.outbox_deliveries delivery
        WHERE delivery.tenant_id=$1 AND delivery.event_id=$2
          AND delivery.consumer='evidence-verify-job-enqueuer'`,
      [tenantA.tenantId, malformedEventId]
    );
    expect(malformed.rows[0]).toEqual({ status: "quarantined", attempt_count: 1, jobs: 0 });
    const operations = await inspectorPool.query<{ id: string; state: string }>(
      `SELECT id,state FROM bm.evidence_async_operations
        WHERE id=ANY($1::uuid[]) ORDER BY id`,
      [[malformedAuthority.operationId, valid.operationId]]
    );
    expect(operations.rows).toHaveLength(2);
    expect(operations.rows.every((row) => row.state === "succeeded")).toBe(true);
  });

  it("concurrently terminalizes malformed v2 and enqueues valid v2 exactly once", async () => {
    const malformedAuthority = await insertAuthoritativeVerificationFixture(tenantA, 1_000);
    const malformedEventId = await insertVerificationDelivery(
      tenantA, malformedAuthority, JSON.stringify("1e3")
    );
    await delay(5);
    const valid = await insertCanonicalVerificationDelivery(tenantB, 1_000);
    const results = await Promise.all([
      processOneEvidenceVerificationJobEnqueue(workerPool),
      processOneEvidenceVerificationJobEnqueue(workerPool)
    ]);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "quarantined", eventId: malformedEventId }),
      expect.objectContaining({ status: "enqueued", eventId: valid.eventId })
    ]));
    const counts = await inspectorPool.query(
      `SELECT
        (SELECT count(*)::int FROM bm.durable_jobs WHERE source_outbox_event_id=$1) AS malformed_jobs,
        (SELECT count(*)::int FROM bm.durable_jobs WHERE source_outbox_event_id=$2) AS valid_jobs,
        (SELECT count(*)::int FROM bm.job_enqueue_receipts WHERE outbox_event_id=$2) AS receipts,
        (SELECT count(*)::int FROM bm.consumer_effects
          WHERE event_id=$2 AND consumer='evidence-verify-job-enqueuer') AS effects`,
      [malformedEventId, valid.eventId]
    );
    expect(counts.rows[0]).toEqual({ malformed_jobs: 0, valid_jobs: 1, receipts: 1, effects: 1 });
  });

  it("denies direct bm_app v1/v2 forgery while preserving trusted v2 and unrelated outbox INSERT", async () => {
    for (const [eventType, schemaVersion, version] of [
      ["internal.evidence.verify.v1", 1, 1],
      ["internal.evidence.verify.v2", 2, "1"]
    ] as const) {
      const aggregateId = randomUUID();
      const payload = JSON.stringify({
        evidence_id: aggregateId,
        evidence_object_version: version
      });
      await expect(withPolicyTransaction(
        pool,
        { actorId: tenantA.ownerId, tenantId: tenantA.tenantId },
        (client) => client.query(
          `INSERT INTO bm.outbox_events
            (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,
             event_type,schema_version,payload)
           VALUES ($1,$2,$3,'evidence',$4,1,$5,$6,$7::jsonb)`,
          [tenantA.tenantId, randomUUID(), tenantA.locationId, aggregateId,
            eventType, schemaVersion, payload]
        )
      )).rejects.toThrow(/cannot create Foundation evidence verification events/u);
    }

    await expect(withPolicyTransaction(
      pool,
      { actorId: tenantA.ownerId, tenantId: tenantA.tenantId },
      (client) => client.query(
        `INSERT INTO bm.outbox_events
          (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,
           event_type,schema_version,payload,recovery_operation_id,recovery_source_event_id)
         VALUES ($1,$2,$3,'evidence',$4,1,'internal.evidence.verify.v2',2,$5::jsonb,$6,$7)`,
        [tenantA.tenantId, randomUUID(), tenantA.locationId, randomUUID(),
          JSON.stringify({ evidence_id: randomUUID(), evidence_object_version: "1" }),
          randomUUID(), randomUUID()]
      )
    )).rejects.toThrow(/cannot create Foundation evidence verification events/u);

    await expect(withPolicyTransaction(
      pool,
      { actorId: tenantA.ownerId, tenantId: tenantA.tenantId },
      (client) => client.query(
        `INSERT INTO bm.outbox_events
          (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,
           event_type,schema_version,payload)
         VALUES ($1,$2,$3,'foundation_counter',$4,1,'internal.foundation.probe.v1',1,'{}')`,
        [tenantA.tenantId, randomUUID(), tenantA.locationId, randomUUID()]
      )
    )).resolves.toMatchObject({ rowCount: 1 });

    const intake = await start(tenantA);
    const committed = await commit(tenantA, intake.id);
    const trusted = await inspectorPool.query(
      `SELECT event_type,schema_version,payload FROM bm.outbox_events
        WHERE tenant_id=$1 AND id=$2`,
      [tenantA.tenantId, committed.outbox_event_id]
    );
    expect(trusted.rows[0]).toEqual({
      event_type: "internal.evidence.verify.v2", schema_version: 2,
      payload: { evidence_id: intake.id, evidence_object_version: "1" }
    });
  });

  it("uses only closed fixed commands and preserves app/worker raw privilege denial", async () => {
    const functionRows = await inspectorPool.query<{ proname: string; arguments: string; worker_execute: boolean }>(
      `SELECT procedure.proname, pg_get_function_identity_arguments(procedure.oid) AS arguments,
              has_function_privilege('bm_worker',procedure.oid,'EXECUTE') AS worker_execute
         FROM pg_proc procedure
         JOIN pg_namespace namespace ON namespace.oid=procedure.pronamespace
        WHERE namespace.nspname='bm' AND procedure.proname LIKE 'queue_%evidence_verify%'
        ORDER BY procedure.proname`
    );
    expect(functionRows.rows.map((row) => row.proname)).toEqual([
      "queue_claim_next_evidence_verify_job",
      "queue_enqueue_next_evidence_verify",
      "queue_settle_evidence_verify_failure",
      "queue_settle_evidence_verify_success"
    ]);
    expect(functionRows.rows.every((row) => row.worker_execute)).toBe(true);
    expect(functionRows.rows.map((row) => row.arguments).join(" "))
      .not.toMatch(/tenant|consumer|handler|worker.principal|regclass|table|schema/iu);

    const acl = await inspectorPool.query(
      `SELECT
        has_table_privilege('bm_worker','bm.durable_jobs','SELECT') AS worker_job_select,
        has_table_privilege('bm_worker','bm.outbox_deliveries','UPDATE') AS worker_delivery_update,
        has_table_privilege('bm_app','bm.outbox_deliveries','SELECT') AS app_delivery_select,
        has_table_privilege('bm_app','bm.durable_jobs','INSERT') AS app_job_insert,
        has_table_privilege('bm_app','bm.consumer_effects','INSERT') AS app_effect_insert,
        has_table_privilege('bm_app','bm.evidence_async_operations','UPDATE') AS app_operation_update,
        has_table_privilege('bm_app','bm.evidence_objects','UPDATE') AS app_evidence_update,
        has_table_privilege('bm_app','bm.evidence_object_versions','INSERT') AS app_version_insert`
    );
    expect(acl.rows[0]).toEqual({
      worker_job_select: false,
      worker_delivery_update: false,
      app_delivery_select: false,
      app_job_insert: false,
      app_effect_insert: false,
      app_operation_update: false,
      app_evidence_update: false,
      app_version_insert: false
    });
    await expect(withWorkerTransaction(workerPool, (client) => client.query("SELECT * FROM bm.durable_jobs")))
      .rejects.toThrow(/permission denied/u);
    await expect(withPolicyTransaction(
      pool,
      { actorId: tenantA.ownerId, tenantId: tenantA.tenantId },
      (client) => client.query("SELECT lease_token FROM bm.outbox_deliveries")
    )).rejects.toThrow(/permission denied/u);

    const replacedFunctions = await inspectorPool.query<{
      proname: string;
      prosecdef: boolean;
      proconfig: string[];
      owner: string;
      public_execute: boolean;
      app_execute: boolean;
      worker_execute: boolean;
    }>(
      `SELECT procedure.proname,procedure.prosecdef,procedure.proconfig,
              owner.rolname AS owner,
              has_function_privilege('public',procedure.oid,'EXECUTE') AS public_execute,
              has_function_privilege('bm_app',procedure.oid,'EXECUTE') AS app_execute,
              has_function_privilege('bm_worker',procedure.oid,'EXECUTE') AS worker_execute
         FROM pg_proc procedure
         JOIN pg_namespace namespace ON namespace.oid=procedure.pronamespace
         JOIN pg_roles owner ON owner.oid=procedure.proowner
        WHERE namespace.nspname='bm'
          AND procedure.proname IN (
            'commit_evidence_content','queue_enqueue_next_evidence_verify',
            'queue_claim_next_evidence_verify_job'
          )
        ORDER BY procedure.proname`
    );
    expect(replacedFunctions.rows).toEqual([
      {
        proname: "commit_evidence_content", prosecdef: true,
        proconfig: ["search_path=pg_catalog"], owner: "bm_queue_executor",
        public_execute: false, app_execute: true, worker_execute: false
      },
      {
        proname: "queue_claim_next_evidence_verify_job", prosecdef: true,
        proconfig: ["search_path=pg_catalog"], owner: "bm_queue_executor",
        public_execute: false, app_execute: false, worker_execute: true
      },
      {
        proname: "queue_enqueue_next_evidence_verify", prosecdef: true,
        proconfig: ["search_path=pg_catalog"], owner: "bm_queue_executor",
        public_execute: false, app_execute: false, worker_execute: true
      }
    ]);

    const reservedEventGuard = await inspectorPool.query(
      `SELECT procedure.prosecdef,procedure.proconfig,owner.rolname AS owner,
              has_function_privilege('public',procedure.oid,'EXECUTE') AS public_execute,
              has_function_privilege('bm_app',procedure.oid,'EXECUTE') AS app_execute,
              has_function_privilege('bm_worker',procedure.oid,'EXECUTE') AS worker_execute,
              trigger.tgenabled,trigger.tgtype
         FROM pg_proc procedure
         JOIN pg_namespace namespace ON namespace.oid=procedure.pronamespace
         JOIN pg_roles owner ON owner.oid=procedure.proowner
         JOIN pg_trigger trigger ON trigger.tgfoid=procedure.oid AND NOT trigger.tgisinternal
        WHERE namespace.nspname='bm'
          AND procedure.proname='guard_reserved_evidence_verify_event_insert'`
    );
    expect(reservedEventGuard.rows).toEqual([{
      prosecdef: false, proconfig: ["search_path=pg_catalog"], owner: "bm_queue_executor",
      public_execute: false, app_execute: false, worker_execute: false,
      tgenabled: "O", tgtype: 7
    }]);
  });
});

describe("BM-008 Foundation reviewed manual transitions", () => {
  it("allows only reviewed clean-to-quarantine and content-bearing rejection transitions", async () => {
    const intake = await start(tenantA);
    const committed = await commit(tenantA, intake.id);
    const claim = await claimExpected(await enqueueExpected(committed.outbox_event_id));
    await settleEvidenceVerificationSuccess(workerPool, claim, {
      objectState: "present", checksumSha256: checksum, byteSize: 5,
      detectedMediaType: "application/pdf"
    });
    const quarantineKey = randomUUID();
    const quarantined = await quarantineEvidenceContent(pool, {
      tenantId: tenantA.tenantId,
      actorId: tenantA.ownerId,
      evidenceId: intake.id,
      expectedEvidenceVersion: 3,
      reasonCode: "MANUAL_REVIEW_REQUIRED",
      idempotencyKey: quarantineKey
    });
    expect(quarantined).toMatchObject({ status: "quarantined", evidence_version: 4 });
    await expect(quarantineEvidenceContent(pool, {
      tenantId: tenantA.tenantId,
      actorId: tenantA.ownerId,
      evidenceId: intake.id,
      expectedEvidenceVersion: 3,
      reasonCode: "MANUAL_REVIEW_REQUIRED",
      idempotencyKey: quarantineKey
    })).resolves.toEqual(quarantined);
    const rejected = await rejectEvidenceContent(pool, {
      tenantId: tenantA.tenantId,
      actorId: tenantA.ownerId,
      evidenceId: intake.id,
      expectedEvidenceVersion: 4,
      reasonCode: "UNSUPPORTED_CONTENT",
      idempotencyKey: randomUUID()
    });
    expect(rejected).toMatchObject({ status: "rejected", evidence_version: 5 });
    await expect(withPolicyTransaction(
      pool,
      { actorId: tenantA.ownerId, tenantId: tenantA.tenantId },
      (client) => client.query("UPDATE bm.evidence_objects SET status='clean',version=6 WHERE id=$1", [intake.id])
    )).rejects.toThrow(/permission denied|reviewed command/u);
  });

  it("rejects arbitrary manual reason codes and cannot reject while verification is active", async () => {
    const intake = await start(tenantA);
    await commit(tenantA, intake.id);
    await expect(withPolicyTransaction(
      pool,
      { actorId: tenantA.ownerId, tenantId: tenantA.tenantId },
      (client) => client.query("SELECT bm.reject_evidence_content($1,2,'ARBITRARY',$2)", [intake.id, randomUUID()])
    )).rejects.toThrow(/reason is not reviewed/u);
    await expect(rejectEvidenceContent(pool, {
      tenantId: tenantA.tenantId,
      actorId: tenantA.ownerId,
      evidenceId: intake.id,
      expectedEvidenceVersion: 2,
      reasonCode: "SECURITY_POLICY",
      idempotencyKey: randomUUID()
    })).rejects.toThrow(/verification is still active/u);
  });
});
