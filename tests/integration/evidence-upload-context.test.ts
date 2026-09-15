import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  approveSupportGrant,
  assignLocation,
  claimNextEvidenceVerificationJob,
  commitEvidenceContent,
  createDatabasePool,
  createTenantFoundation,
  delegatePermission,
  getEvidenceUploadContext,
  processOneEvidenceVerificationJobEnqueue,
  provisionTenantPrimaryOwner,
  rejectEvidenceContent,
  requestSupportGrant,
  revokeSupportGrant,
  settleEvidenceVerificationSuccess,
  startEvidenceIntake,
  type EvidenceUploadContext
} from "@bm/database";
import { withPolicyTransaction } from "../../packages/database/src/pool.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || workerUrl === undefined || migrationUrl === undefined) {
  throw new Error("Evidence upload-context tests require all three test database URLs.");
}

const pool = createDatabasePool(runtimeUrl);
const workerPool = createDatabasePool(workerUrl);
const inspectorPool = createDatabasePool(migrationUrl);
const declaredChecksum = "b".repeat(64);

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
let managerAllowedId: string;
let managerNoCreateId: string;
let managerWrongLocationId: string;
let employeeId: string;
let unassignedId: string;
let administratorId: string;
let unknownEvidenceId: string;
let foreignEvidenceId: string;
let otherLocationEvidenceId: string;
let quarantinedEvidenceId: string;
let cleanEvidenceId: string;
let rejectedEvidenceId: string;
let readOnlyGrantId: string;
let fullGrantId: string;
let fullWrongLocationGrantId: string;
let fullWrongActionGrantId: string;
let fullWrongFieldGrantId: string;
let expiredGrantId: string;
let revokedGrantId: string;
let boundaryGrantId: string;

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
    tenantName: `Synthetic upload-context ${label} tenant`,
    legalEntityName: `Synthetic upload-context ${label} entity`,
    locationName: `Synthetic upload-context ${label} location`,
    locationType: "gas_station",
    timezone: "America/New_York",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  await pool.query(
    `INSERT INTO bm_auth.users (id,name,email,email_verified,status)
     VALUES ($1,$2,$3,true,'active')`,
    [ownerId, `Synthetic upload-context ${label} owner`,
      `upload-context-${label}-${ownerId}@example.invalid`]
  );
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerId);
  await withPolicyTransaction(pool, { actorId: ownerId, tenantId }, (client) => client.query(
    `INSERT INTO bm.locations
      (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
       currency_precision,pnc_window_cutoff,business_day_cutoff)
     VALUES ($1,$2,$3,$4,'gas_station','America/New_York','USD',2,'22:00','04:00')`,
    [tenantId, otherLocationId, legalEntityId, `Synthetic upload-context ${label} other location`]
  ));
  return { tenantId, ownerId, ownerMembershipId, legalEntityId, locationId, otherLocationId };
}

async function addIdentity(label: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.users (id,name,email,email_verified,status)
     VALUES ($1,$2,$3,true,'active')`,
    [id, `Synthetic upload-context ${label}`, `upload-context-${label}-${id}@example.invalid`]
  );
  return id;
}

async function addAssignedMember(
  userId: string,
  role: "manager" | "employee",
  locationId: string,
  actions: readonly ("view" | "create")[]
): Promise<void> {
  const membershipId = await addTenantMembership(pool, {
    tenantId: tenantA.tenantId,
    actorUserId: tenantA.ownerId,
    subjectUserId: userId,
    role,
    idempotencyKey: randomUUID()
  });
  await assignLocation(pool, {
    tenantId: tenantA.tenantId,
    actorUserId: tenantA.ownerId,
    membershipId,
    locationId,
    role,
    activeFrom: "2026-01-01",
    idempotencyKey: randomUUID()
  });
  await delegatePermission(pool, {
    tenantId: tenantA.tenantId,
    actorUserId: tenantA.ownerId,
    subjectMembershipId: membershipId,
    grant: {
      locationId,
      feature: "evidence",
      actions,
      fields: ["evidence"],
      canDelegate: false
    },
    idempotencyKey: randomUUID()
  });
}

async function startUnknown(selected: Fixture, locationId = selected.locationId): Promise<string> {
  return (await startEvidenceIntake(pool, {
    tenantId: selected.tenantId,
    actorId: selected.ownerId,
    locationId,
    originalFilename: "unknown-entry.pdf",
    declaredMediaType: "application/pdf",
    declaredByteSize: 5,
    declaredChecksumSha256: declaredChecksum,
    purpose: "entry_attachment",
    idempotencyKey: randomUUID()
  })).id;
}

function actorInput(
  actorId: string,
  evidenceId = unknownEvidenceId,
  supportGrantId?: string
): Parameters<typeof getEvidenceUploadContext>[1] {
  return {
    tenantId: tenantA.tenantId,
    actorId,
    evidenceId,
    ...(supportGrantId === undefined ? {} : { supportGrantId })
  };
}

async function commitUnknown(evidenceId: string) {
  return commitEvidenceContent(pool, {
    tenantId: tenantA.tenantId,
    actorId: tenantA.ownerId,
    evidenceId,
    expectedEvidenceVersion: 1,
    objectVersion: 1,
    actualMediaType: "application/pdf",
    actualByteSize: 5,
    actualChecksumSha256: declaredChecksum,
    storageProvider: "local-test",
    storageKey: `tenants/${tenantA.tenantId}/evidence/${evidenceId}/versions/1/original`,
    idempotencyKey: randomUUID()
  });
}

async function settleClean(evidenceId: string): Promise<number> {
  for (let index = 0; index < 500; index += 1) {
    const result = await processOneEvidenceVerificationJobEnqueue(workerPool);
    if (result.status === "idle") break;
  }
  for (let index = 0; index < 500; index += 1) {
    const result = await claimNextEvidenceVerificationJob(workerPool);
    if (result.status === "idle") break;
    if (result.status === "claimed") {
      const settled = await settleEvidenceVerificationSuccess(workerPool, result.claim, {
        objectState: "present",
        checksumSha256: result.claim.storedChecksumSha256,
        byteSize: result.claim.storedByteSize,
        detectedMediaType: result.claim.storedMediaType
      });
      if (result.claim.evidenceId === evidenceId) return settled.evidence_version;
    }
  }
  throw new Error("The expected upload-context evidence did not settle clean.");
}

async function supportGrant(options: {
  readonly mode: "READ_ONLY" | "FULL";
  readonly locations?: readonly string[];
  readonly actions?: readonly ("view" | "create")[];
  readonly fields?: readonly string[];
  readonly startsAt?: Date;
  readonly endsAt?: Date;
}): Promise<string> {
  const id = await requestSupportGrant(pool, {
    tenantId: tenantA.tenantId,
    administratorUserId: administratorId,
    mode: options.mode,
    locations: options.locations ?? [tenantA.locationId],
    features: ["evidence"],
    actions: options.actions ?? (options.mode === "READ_ONLY" ? ["view"] : ["create"]),
    fields: options.fields ?? ["evidence"],
    startsAt: options.startsAt ?? new Date(Date.now() - 60_000),
    endsAt: options.endsAt ?? new Date(Date.now() + 3_600_000),
    idempotencyKey: randomUUID()
  });
  await approveSupportGrant(pool, {
    tenantId: tenantA.tenantId,
    grantId: id,
    ownerUserId: tenantA.ownerId,
    authMethod: "passkey",
    expectedVersion: 1,
    idempotencyKey: randomUUID()
  });
  return id;
}

async function boundaryContext(
  boundary: "before_start" | "at_start" | "before_end" | "at_end"
): Promise<EvidenceUploadContext | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_app");
    await client.query("SELECT set_config('app.actor_id',$1,true)", [administratorId]);
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantA.tenantId]);
    await client.query("SELECT set_config('app.support_grant_id',$1,true)", [boundaryGrantId]);
    const result = await client.query<{ result: EvidenceUploadContext | null }>(
      "SELECT bm.test_evidence_upload_context_boundary($1,$2,$3) AS result",
      [boundaryGrantId, unknownEvidenceId, boundary]
    );
    await client.query("ROLLBACK");
    return result.rows[0]?.result ?? null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  tenantA = await fixture("a");
  tenantB = await fixture("b");
  partnerId = await addIdentity("partner");
  managerAllowedId = await addIdentity("manager-allowed");
  managerNoCreateId = await addIdentity("manager-no-create");
  managerWrongLocationId = await addIdentity("manager-wrong-location");
  employeeId = await addIdentity("employee");
  unassignedId = await addIdentity("unassigned");
  administratorId = await addIdentity("administrator");
  await pool.query(
    "INSERT INTO bm_auth.platform_administrators (user_id,status) VALUES ($1,'active')",
    [administratorId]
  );

  await addTenantMembership(pool, {
    tenantId: tenantA.tenantId,
    actorUserId: tenantA.ownerId,
    subjectUserId: partnerId,
    role: "partner",
    idempotencyKey: randomUUID()
  });
  await addAssignedMember(managerAllowedId, "manager", tenantA.locationId, ["create"]);
  await addAssignedMember(managerNoCreateId, "manager", tenantA.locationId, ["view"]);
  await addAssignedMember(managerWrongLocationId, "manager", tenantA.otherLocationId, ["create"]);
  await addAssignedMember(employeeId, "employee", tenantA.locationId, ["create"]);

  unknownEvidenceId = await startUnknown(tenantA);
  foreignEvidenceId = await startUnknown(tenantB);
  otherLocationEvidenceId = await startUnknown(tenantA, tenantA.otherLocationId);

  cleanEvidenceId = await startUnknown(tenantA);
  await commitUnknown(cleanEvidenceId);
  await settleClean(cleanEvidenceId);

  rejectedEvidenceId = await startUnknown(tenantA);
  await commitUnknown(rejectedEvidenceId);
  const rejectedVersion = await settleClean(rejectedEvidenceId);
  await rejectEvidenceContent(pool, {
    tenantId: tenantA.tenantId,
    actorId: tenantA.ownerId,
    evidenceId: rejectedEvidenceId,
    expectedEvidenceVersion: rejectedVersion,
    reasonCode: "SECURITY_POLICY",
    idempotencyKey: randomUUID()
  });

  quarantinedEvidenceId = await startUnknown(tenantA);
  await commitUnknown(quarantinedEvidenceId);

  readOnlyGrantId = await supportGrant({ mode: "READ_ONLY" });
  fullGrantId = await supportGrant({ mode: "FULL" });
  fullWrongLocationGrantId = await supportGrant({
    mode: "FULL",
    locations: [tenantA.otherLocationId]
  });
  fullWrongActionGrantId = await supportGrant({ mode: "FULL", actions: ["view"] });
  fullWrongFieldGrantId = await supportGrant({ mode: "FULL", fields: ["metadata"] });
  expiredGrantId = await supportGrant({
    mode: "FULL",
    startsAt: new Date(Date.now() - 120_000),
    endsAt: new Date(Date.now() - 60_000)
  });
  revokedGrantId = await supportGrant({ mode: "FULL" });
  await revokeSupportGrant(pool, {
    tenantId: tenantA.tenantId,
    grantId: revokedGrantId,
    ownerUserId: tenantA.ownerId,
    expectedVersion: 2,
    idempotencyKey: randomUUID()
  });
  boundaryGrantId = await supportGrant({ mode: "FULL" });

  // Test-only database-clock harness: each timestamp adjustment and projection
  // occur in one SQL statement, then the caller transaction rolls back.
  await inspectorPool.query(`
    CREATE FUNCTION bm.test_evidence_upload_context_boundary(
      requested_grant_id uuid,
      requested_evidence_id uuid,
      requested_boundary text
    ) RETURNS jsonb
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog
    AS $test$
    BEGIN
      IF requested_boundary = 'before_start' THEN
        UPDATE bm.support_grants
           SET starts_at = statement_timestamp() + interval '1 microsecond',
               ends_at = statement_timestamp() + interval '1 hour'
         WHERE id = requested_grant_id;
      ELSIF requested_boundary = 'at_start' THEN
        UPDATE bm.support_grants
           SET starts_at = statement_timestamp(),
               ends_at = statement_timestamp() + interval '1 hour'
         WHERE id = requested_grant_id;
      ELSIF requested_boundary = 'before_end' THEN
        UPDATE bm.support_grants
           SET starts_at = statement_timestamp() - interval '1 hour',
               ends_at = statement_timestamp() + interval '1 microsecond'
         WHERE id = requested_grant_id;
      ELSIF requested_boundary = 'at_end' THEN
        UPDATE bm.support_grants
           SET starts_at = statement_timestamp() - interval '1 hour',
               ends_at = statement_timestamp()
         WHERE id = requested_grant_id;
      ELSE
        RAISE EXCEPTION 'Unknown test boundary';
      END IF;
      RETURN bm.get_evidence_upload_context(requested_evidence_id);
    END
    $test$;
    REVOKE EXECUTE ON FUNCTION bm.test_evidence_upload_context_boundary(uuid,uuid,text)
      FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION bm.test_evidence_upload_context_boundary(uuid,uuid,text)
      TO bm_app;
  `);
});

afterAll(async () => {
  await inspectorPool.query(
    "DROP FUNCTION IF EXISTS bm.test_evidence_upload_context_boundary(uuid,uuid,text)"
  ).catch(() => undefined);
  await Promise.all([pool.end(), workerPool.end(), inspectorPool.end()]);
});

describe("BM-008 create-authorized evidence upload context", () => {
  it("allows the primary owner for unknown-sensitivity evidence", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(tenantA.ownerId)))
      .resolves.toMatchObject({ metadataVersion: 1, nextObjectVersion: 1 });
  });

  it("requires the authenticated identity to remain active", async () => {
    await pool.query("UPDATE bm_auth.users SET status='suspended' WHERE id=$1", [tenantA.ownerId]);
    try {
      await expect(getEvidenceUploadContext(pool, actorInput(tenantA.ownerId)))
        .resolves.toBeNull();
    } finally {
      await pool.query("UPDATE bm_auth.users SET status='active' WHERE id=$1", [tenantA.ownerId]);
    }
  });

  it("allows a partner with evidence/create", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(partnerId)))
      .resolves.toMatchObject({ metadataVersion: 1, nextObjectVersion: 1 });
  });

  it("allows a manager with exact location evidence/create", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(managerAllowedId)))
      .resolves.toMatchObject({ metadataVersion: 1, nextObjectVersion: 1 });
  });

  it("denies a manager without evidence/create", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(managerNoCreateId))).resolves.toBeNull();
  });

  it("denies a create-enabled manager assigned to another location", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(managerWrongLocationId)))
      .resolves.toBeNull();
  });

  it("denies an employee even when an evidence/create grant exists", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(employeeId))).resolves.toBeNull();
  });

  it("denies an active but unassigned identity", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(unassignedId))).resolves.toBeNull();
  });

  it("denies a platform administrator without an approved support context", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(administratorId))).resolves.toBeNull();
  });

  it("denies READ_ONLY support for mutation preparation", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(
      administratorId, unknownEvidenceId, readOnlyGrantId
    ))).resolves.toBeNull();
  });

  it("allows FULL support with exact evidence/create location and field scope", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(
      administratorId, unknownEvidenceId, fullGrantId
    ))).resolves.toMatchObject({ metadataVersion: 1, nextObjectVersion: 1 });
  });

  it("denies FULL support at the wrong location", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(
      administratorId, unknownEvidenceId, fullWrongLocationGrantId
    ))).resolves.toBeNull();
  });

  it("denies FULL support without the exact create action", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(
      administratorId, unknownEvidenceId, fullWrongActionGrantId
    ))).resolves.toBeNull();
  });

  it("denies FULL support without the exact evidence field", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(
      administratorId, unknownEvidenceId, fullWrongFieldGrantId
    ))).resolves.toBeNull();
  });

  it("denies expired and revoked support", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(
      administratorId, unknownEvidenceId, expiredGrantId
    ))).rejects.toThrow(/not active/u);
    await expect(getEvidenceUploadContext(pool, actorInput(
      administratorId, unknownEvidenceId, revokedGrantId
    ))).rejects.toThrow(/not active/u);
  });

  it("uses half-open database time for support start and end", async () => {
    await expect(boundaryContext("before_start")).resolves.toBeNull();
    await expect(boundaryContext("at_start")).resolves.toMatchObject({ nextObjectVersion: 1 });
    await expect(boundaryContext("before_end")).resolves.toMatchObject({ nextObjectVersion: 1 });
    await expect(boundaryContext("at_end")).resolves.toBeNull();
  });

  it("returns the same inaccessible result for a valid foreign ID and a random UUID", async () => {
    const foreign = await getEvidenceUploadContext(pool, actorInput(tenantA.ownerId, foreignEvidenceId));
    const random = await getEvidenceUploadContext(pool, actorInput(tenantA.ownerId, randomUUID()));
    expect(foreign).toBeNull();
    expect(random).toEqual(foreign);
  });

  it("denies valid same-tenant evidence outside a manager's authorized location", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(
      managerAllowedId, otherLocationEvidenceId
    ))).resolves.toBeNull();
  });

  it("allows create context while ordinary unknown-sensitivity view stays denied", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(tenantA.ownerId)))
      .resolves.toMatchObject({ nextObjectVersion: 1 });
    const ordinary = await withPolicyTransaction(
      pool,
      { actorId: tenantA.ownerId, tenantId: tenantA.tenantId },
      async (client) => ({
        evidence: (await client.query(
          "SELECT id FROM bm.evidence_objects WHERE id=$1",
          [unknownEvidenceId]
        )).rowCount,
        declarations: (await client.query(
          "SELECT evidence_id FROM bm.evidence_intake_declarations WHERE evidence_id=$1",
          [unknownEvidenceId]
        )).rowCount
      })
    );
    expect(ordinary).toEqual({ evidence: 0, declarations: 0 });
  });

  it("returns only the approved minimum projection and no storage/capability data", async () => {
    const context = await getEvidenceUploadContext(pool, actorInput(tenantA.ownerId));
    expect(context).toEqual({
      metadataVersion: 1,
      currentObjectVersion: null,
      nextObjectVersion: 1,
      purpose: "entry_attachment",
      originalFilename: "unknown-entry.pdf",
      declaredMediaType: "application/pdf",
      declaredByteSize: 5,
      declaredChecksumSha256: declaredChecksum
    });
    const serialized = JSON.stringify(context);
    expect(serialized).not.toMatch(
      /"(?:tenantId|sensitivity|createdBy|createdAt|storageKey|storageProvider|filesystemPath|providerCredentials|workerCapability|leaseToken|job|attempt|audit|support)"\s*:/iu
    );
  });

  it("is side-effect-free across repeated projections", async () => {
    const snapshot = async () => (await inspectorPool.query(
      `SELECT jsonb_build_object(
        'evidence', (SELECT to_jsonb(object) FROM bm.evidence_objects object
          WHERE tenant_id=$1 AND id=$2),
        'declarations', (SELECT count(*)::int FROM bm.evidence_intake_declarations
          WHERE tenant_id=$1 AND evidence_id=$2),
        'versions', (SELECT count(*)::int FROM bm.evidence_object_versions
          WHERE tenant_id=$1 AND evidence_id=$2),
        'operations', (SELECT count(*)::int FROM bm.evidence_async_operations
          WHERE tenant_id=$1 AND evidence_id=$2),
        'audits', (SELECT count(*)::int FROM bm.audit_events
          WHERE tenant_id=$1 AND record_id=$2),
        'outbox', (SELECT count(*)::int FROM bm.outbox_events
          WHERE tenant_id=$1 AND aggregate_id=$2),
        'deliveries', (SELECT count(*)::int FROM bm.outbox_deliveries delivery
          JOIN bm.outbox_events event ON event.tenant_id=delivery.tenant_id AND event.id=delivery.event_id
          WHERE event.tenant_id=$1 AND event.aggregate_id=$2),
        'jobs', (SELECT count(*)::int FROM bm.durable_jobs
          WHERE tenant_id=$1 AND evidence_id=$2),
        'markers', (SELECT count(*)::int FROM bm.evidence_object_reconciliation_markers
          WHERE tenant_id=$1 AND evidence_id=$2),
        'idempotency', (SELECT count(*)::int FROM bm.idempotency_records
          WHERE tenant_id=$1 AND response->>'id'=$2::text)
      ) AS state`,
      [tenantA.tenantId, unknownEvidenceId]
    )).rows[0]?.state;
    const before = await snapshot();
    const first = await getEvidenceUploadContext(pool, actorInput(tenantA.ownerId));
    const second = await getEvidenceUploadContext(pool, actorInput(tenantA.ownerId));
    expect(second).toEqual(first);
    expect(await snapshot()).toEqual(before);
  });

  it("returns first-content context only for awaiting-content state", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(tenantA.ownerId)))
      .resolves.toMatchObject({
        currentObjectVersion: null,
        nextObjectVersion: 1
      });
  });

  it("returns quarantined content as exact-replay-only context", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(
      tenantA.ownerId, quarantinedEvidenceId
    ))).resolves.toMatchObject({
      currentObjectVersion: 1,
      nextObjectVersion: null
    });
  });

  it("returns clean content as exact-replay-only without an overwrite version", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(
      tenantA.ownerId, cleanEvidenceId
    ))).resolves.toMatchObject({
      currentObjectVersion: 1,
      nextObjectVersion: null
    });
  });

  it("fails closed for rejected evidence", async () => {
    await expect(getEvidenceUploadContext(pool, actorInput(
      tenantA.ownerId, rejectedEvidenceId
    ))).resolves.toBeNull();
  });

  it("does not broaden bm_app evidence table privileges", async () => {
    const acl = await inspectorPool.query(
      `SELECT
        has_table_privilege('bm_app','bm.evidence_objects','SELECT') AS object_select,
        has_table_privilege('bm_app','bm.evidence_objects','INSERT,UPDATE,DELETE') AS object_mutate,
        has_table_privilege('bm_app','bm.evidence_object_versions','SELECT') AS version_select,
        has_table_privilege('bm_app','bm.evidence_object_versions','INSERT,UPDATE,DELETE') AS version_mutate,
        has_table_privilege('bm_app','bm.evidence_intake_declarations','SELECT') AS declaration_select,
        has_table_privilege('bm_app','bm.evidence_intake_declarations','INSERT,UPDATE,DELETE') AS declaration_mutate`
    );
    expect(acl.rows[0]).toEqual({
      object_select: true,
      object_mutate: false,
      version_select: true,
      version_mutate: false,
      declaration_select: true,
      declaration_mutate: false
    });
  });

  it("keeps bm_worker at zero table/sequence ACL and denies this projection", async () => {
    const tableAcl = await inspectorPool.query<{ allowed: number }>(
      `SELECT count(*)::int AS allowed
         FROM pg_class class
         JOIN pg_namespace namespace ON namespace.oid=class.relnamespace
        WHERE namespace.nspname='bm' AND class.relkind IN ('r','p') AND (
          has_table_privilege('bm_worker',class.oid,'SELECT') OR
          has_table_privilege('bm_worker',class.oid,'INSERT') OR
          has_table_privilege('bm_worker',class.oid,'UPDATE') OR
          has_table_privilege('bm_worker',class.oid,'DELETE') OR
          has_table_privilege('bm_worker',class.oid,'TRUNCATE') OR
          has_table_privilege('bm_worker',class.oid,'REFERENCES') OR
          has_table_privilege('bm_worker',class.oid,'TRIGGER')
        )`
    );
    const sequenceAcl = await inspectorPool.query<{ allowed: number }>(
      `SELECT count(*)::int AS allowed
         FROM pg_class class
         JOIN pg_namespace namespace ON namespace.oid=class.relnamespace
        WHERE namespace.nspname='bm' AND class.relkind='S' AND (
          has_sequence_privilege('bm_worker',class.oid,'USAGE') OR
          has_sequence_privilege('bm_worker',class.oid,'SELECT') OR
          has_sequence_privilege('bm_worker',class.oid,'UPDATE')
        )`
    );
    expect(tableAcl.rows[0]?.allowed).toBe(0);
    expect(sequenceAcl.rows[0]?.allowed).toBe(0);
  });

  it("uses the reviewed fixed-search-path application-command owner and exact ACL", async () => {
    const routine = await inspectorPool.query(
      `SELECT procedure.prosecdef,procedure.provolatile,procedure.proconfig,
              owner.rolname AS owner,
              has_function_privilege('public',procedure.oid,'EXECUTE') AS public_execute,
              has_function_privilege('bm_app',procedure.oid,'EXECUTE') AS app_execute,
              has_function_privilege('bm_worker',procedure.oid,'EXECUTE') AS worker_execute,
              pg_get_function_identity_arguments(procedure.oid) AS arguments
         FROM pg_proc procedure
         JOIN pg_namespace namespace ON namespace.oid=procedure.pronamespace
         JOIN pg_roles owner ON owner.oid=procedure.proowner
        WHERE namespace.nspname='bm' AND procedure.proname='get_evidence_upload_context'`
    );
    expect(routine.rows).toEqual([{
      prosecdef: true,
      provolatile: "s",
      proconfig: ["search_path=pg_catalog"],
      owner: "bm_queue_executor",
      public_execute: false,
      app_execute: true,
      worker_execute: false,
      arguments: "requested_evidence_id uuid"
    }]);
    await expect(inspectorPool.query(
      "SELECT bm.get_evidence_upload_context($1)",
      [unknownEvidenceId]
    )).rejects.toThrow(/authenticated application principal/u);
  });
});
