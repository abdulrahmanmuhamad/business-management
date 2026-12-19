import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import Ajv2020 from "../../packages/contracts/node_modules/ajv/dist/2020.js";
import addFormats from "../../packages/contracts/node_modules/ajv-formats/dist/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  approveOrExtendSupportGrant,
  assignLocation,
  cancelSafeDrop,
  correctSafeDrop,
  createDatabasePool,
  createScheduleVersion,
  createTemporaryCoverageGrantForSubject,
  createTenantFoundation,
  delegatePermission,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  requestSupportGrant,
  revokePermission,
  revokeSupportGrant,
  revokeTemporaryCoverageGrantForSubject,
  listSafeDropRevisions,
  listSafeDrops,
  withTenantTransaction
} from "@bm/database";
import { type SafeDropCreateCommand } from "@bm/domain";
import {
  cancelSafeDropApplication,
  correctSafeDropApplication,
  createSafeDropApplication,
  getSafeDropApplication,
  listSafeDropsApplication
} from "../../apps/web/lib/operations.js";
import { operationsDatabaseError } from "../../apps/web/lib/operations-api.js";
import {
  encodeSafeDropCursor,
  parseSafeDropCursor,
  type SafeDropCursorScope
} from "../../apps/web/lib/safe-drop-cursor.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const testMigrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (testDatabaseUrl === undefined || testMigrationDatabaseUrl === undefined) {
  throw new Error("BM-012 integration tests require isolated test database URLs.");
}
const pool = createDatabasePool(testDatabaseUrl);
const inspector = createDatabasePool(testMigrationDatabaseUrl);

const schemaPath = resolve(process.cwd(), "docs/m0/contracts/schemas.json");
const schemaUri = pathToFileURL(schemaPath).href;
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, strictTypes: false });
addFormats(ajv);
ajv.addSchema(JSON.parse(readFileSync(schemaPath, "utf8")) as object, schemaUri);
const validateSafeDrop = ajv.compile({ $ref: `${schemaUri}#/$defs/SafeDrop` });
const validateSafeDropPage = ajv.compile({ $ref: `${schemaUri}#/$defs/SafeDropPage` });
const validateSafeDropMutationResult = ajv.compile({ $ref: `${schemaUri}#/$defs/SafeDropMutationResult` });

interface Actor {
  readonly userId: string;
  readonly membershipId: string;
  readonly sessionId: string;
  readonly employeeLocationId?: string;
}

interface Fixture {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly locationId: string;
  readonly otherLocationId: string;
  readonly machineId: string;
  readonly owner: Actor;
}

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`,
    name: `Synthetic ${label}`,
    emailVerified: true
  });
}

async function session(
  userId: string,
  tenantId: string | null,
  supportGrantId: string | null = null,
  authMethod: "email_otp" | "passkey" = "passkey"
): Promise<string> {
  const sessionId = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,
        selected_tenant_id,selected_support_grant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours',$4,
             statement_timestamp(),$5,$6)`,
    [sessionId, userId, randomUUID().replaceAll("-", ""), authMethod, tenantId, supportGrantId]
  );
  return sessionId;
}

async function fixture(
  label: string,
  timezone = "America/New_York",
  businessDayCutoff = "04:00:00"
): Promise<Fixture> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  const otherLocationId = randomUUID();
  const machineId = randomUUID();
  await createTenantFoundation(pool, {
    tenantId,
    legalEntityId,
    locationId,
    tenantName: `Synthetic ${label} tenant`,
    legalEntityName: `Synthetic ${label} entity`,
    locationName: `Synthetic ${label} location`,
    locationType: "gas_station",
    timezone,
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff
  });
  await inspector.query(
    `INSERT INTO bm.locations
       (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
        currency_precision,pnc_window_cutoff,business_day_cutoff)
     VALUES ($1,$2,$3,$4,'restaurant',$5,'USD',2,'22:00','04:00')`,
    [tenantId, otherLocationId, legalEntityId, `Synthetic ${label} other`, timezone]
  );
  await withTenantTransaction(pool, tenantId, (client) => client.query(
    `INSERT INTO bm.pnc_machines
       (tenant_id,id,location_id,label,external_reference,active_from)
     VALUES ($1,$2,$3,$4,$5,'2020-01-01T00:00:00Z')`,
    [tenantId, machineId, locationId, `Synthetic ${label} machine`, `${label}-machine`]
  ));
  const ownerUserId = await identity(`${label}-owner`);
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
  return {
    tenantId,
    legalEntityId,
    locationId,
    otherLocationId,
    machineId,
    owner: {
      userId: ownerUserId,
      membershipId: ownerMembershipId,
      sessionId: await session(ownerUserId, tenantId)
    }
  };
}

async function assignedActor(target: Fixture, label: string, role: "employee" | "manager"): Promise<Actor> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role,
    idempotencyKey: randomUUID()
  });
  const employeeLocationId = await assignLocation(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    membershipId,
    locationId: target.locationId,
    role,
    activeFrom: "2020-01-01",
    idempotencyKey: randomUUID()
  });
  return { userId, membershipId, employeeLocationId, sessionId: await session(userId, target.tenantId) };
}

async function grant(
  target: Fixture,
  subjectMembershipId: string,
  actions: readonly ("view" | "create" | "edit" | "cancel")[]
): Promise<string> {
  return delegatePermission(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectMembershipId,
    grant: {
      locationId: target.locationId,
      feature: "operations",
      actions,
      fields: ["operations.*"],
      canDelegate: false
    },
    idempotencyKey: randomUUID()
  });
}

async function scheduleGrant(target: Fixture, subjectMembershipId: string): Promise<void> {
  await delegatePermission(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectMembershipId,
    grant: {
      locationId: target.locationId,
      feature: "schedules",
      actions: ["view", "create", "edit", "cancel"],
      fields: ["operations.*"],
      canDelegate: false
    },
    idempotencyKey: randomUUID()
  });
}

async function publishAssignments(
  target: Fixture,
  inputs: readonly {
    readonly actor: Actor;
    readonly startsAt: Date;
    readonly endsAt: Date;
  }[]
): Promise<readonly string[]> {
  if (inputs.some((input) => input.actor.employeeLocationId === undefined)) {
    throw new Error("Employee location fixture missing.");
  }
  const draft = await createScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    locationId: target.locationId,
    label: "Synthetic BM-012 assignment",
    idempotencyKey: randomUUID()
  });
  const published = await publishScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    scheduleVersionId: draft.scheduleVersionId,
    expectedScheduleVersion: draft.version,
    assignments: inputs.map(({ actor, startsAt, endsAt }) => ({
      employeeLocationId: actor.employeeLocationId ?? "",
      localDate: startsAt.toISOString().slice(0, 10),
      localStartAt: startsAt.toISOString().slice(0, 19),
      localEndAt: endsAt.toISOString().slice(0, 19),
      resolvedStartAt: startsAt.toISOString(),
      resolvedEndAt: endsAt.toISOString(),
      startUtcOffsetSeconds: 0,
      endUtcOffsetSeconds: 0,
      responsibilities: ["operations"],
      overlapApproved: false
    })),
    idempotencyKey: randomUUID()
  });
  return published.assignmentIds;
}

function body(target: Fixture, overrides: Partial<SafeDropCreateCommand> = {}): SafeDropCreateCommand {
  return {
    occurredAt: "2026-09-17T12:00:00-04:00",
    shiftAssignmentId: null,
    category: "PNC Safe",
    amount: { currency: "USD", minorUnits: "100" },
    pncMachineId: target.machineId,
    ...overrides
  };
}

function create(
  target: Fixture,
  overrides: Partial<SafeDropCreateCommand> = {},
  actor: { readonly sessionId: string; readonly supportGrantId?: string } = target.owner,
  idempotencyKey = randomUUID()
) {
  return createSafeDropApplication(pool, {
    sessionId: actor.sessionId,
    ...(actor.supportGrantId === undefined ? {} : { supportGrantId: actor.supportGrantId }),
    locationId: target.locationId,
    body: body(target, overrides),
    idempotencyKey,
    ...(BigInt(overrides.amount?.minorUnits ?? "0") > 200000n ? { largeAmountConfirmed: true } : {})
  });
}

async function cleanEvidence(target: Fixture): Promise<string> {
  const evidenceId = randomUUID();
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query(
      `INSERT INTO bm.evidence_objects
         (tenant_id,id,location_id,purpose,source_kind,sensitivity,status,
          current_object_version,created_by_actor_id)
       VALUES ($1,$2,$3,'entry_attachment','manual_upload','operational','clean',1,$4)`,
      [target.tenantId, evidenceId, target.locationId, target.owner.userId]
    );
    await client.query(
      `INSERT INTO bm.evidence_object_versions
         (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,
          checksum_sha256,storage_provider,storage_key,created_by_actor_id)
       VALUES ($1,$2,1,'safe-drop.pdf','application/pdf',32,$3,'local_private',$4,$5)`,
      [target.tenantId, evidenceId, "a".repeat(64),
        `tenants/${target.tenantId}/evidence/${evidenceId}/versions/1/original`, target.owner.userId]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return evidenceId;
}

async function supportGrant(
  target: Fixture,
  mode: "READ_ONLY" | "FULL",
  actions: readonly ("view" | "create")[],
  windowMilliseconds = 30 * 60_000
): Promise<{
  readonly administratorId: string;
  readonly sessionId: string;
  readonly supportGrantId: string;
  readonly grantVersion: number;
}> {
  const administratorId = await identity(`bm012-${mode.toLowerCase()}-administrator`);
  await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorId]);
  const requestSession = await session(administratorId, null, null, "email_otp");
  const startsAt = new Date(Date.now() - 60_000).toISOString();
  const endsAt = new Date(Date.now() + windowMilliseconds).toISOString();
  const requested = await requestSupportGrant(pool, {
    sessionId: requestSession,
    administratorId,
    locationIds: [target.locationId],
    actions,
    fields: ["operations.*"],
    startsAt,
    endsAt,
    mode,
    recordTypes: ["operations"],
    idempotencyKey: randomUUID()
  });
  const approved = await approveOrExtendSupportGrant(pool, {
    sessionId: target.owner.sessionId,
    grantId: requested.id,
    expectedVersion: requested.version,
    startsAt,
    endsAt,
    actions,
    fields: ["operations.*"],
    mode,
    recordTypes: ["operations"],
    idempotencyKey: randomUUID()
  });
  return {
    administratorId,
    supportGrantId: approved.id,
    grantVersion: approved.version,
    sessionId: await session(administratorId, target.tenantId, approved.id, "email_otp")
  };
}

async function expectMappedStatus(promise: Promise<unknown>, status: number): Promise<void> {
  try {
    await promise;
    throw new Error("Expected Safe Drop application call to fail.");
  } catch (error) {
    if (error instanceof Error && error.message === "Expected Safe Drop application call to fail.") throw error;
    expect(operationsDatabaseError(error, "create").status).toBe(status);
  }
}

beforeAll(async () => {
  expect((await inspector.query<{ server_version: string }>("SHOW server_version"))
    .rows[0]?.server_version).toContain("18.6");
});

afterAll(async () => {
  await Promise.all([pool.end(), inspector.end()]);
});

describe("BM-012 Safe Drop application create", () => {
  it("creates exact owner PNC/evidence output, preserves money text, and derives business date", async () => {
    const target = await fixture("create-contract", "America/New_York", "22:00:00");
    const evidenceId = await cleanEvidence(target);
    const result = await create(target, {
      occurredAt: "2026-09-18T02:30:00Z",
      notes: "Synthetic sealed bag",
      evidenceIds: [evidenceId],
      amount: { currency: "USD", minorUnits: "9007199254740993" }
    });
    expect(result).toMatchObject({
      tenant_id: target.tenantId,
      location_id: target.locationId,
      original_author_id: target.owner.membershipId,
      business_date: "2026-09-17",
      source_kind: "manual",
      status: "active",
      category: "PNC Safe",
      amount: { currency: "USD", minor_units: "9007199254740993" },
      evidence_ids: [evidenceId],
      pnc_machine_id: target.machineId
    });
    expect(Date.parse(result.editable_until) - Date.parse(result.created_at)).toBe(36 * 60 * 60 * 1000);
    expect(validateSafeDrop(result), JSON.stringify(validateSafeDrop.errors)).toBe(true);
    // 23, and since migration 274 the PNC report day the drop counts on and whether a person chose it.
    expect(Object.keys(result)).toHaveLength(25);
  });

  it("replays one authorized result and maps changed-payload idempotency to 409", async () => {
    const target = await fixture("idempotency");
    const key = randomUUID();
    const first = await create(target, { category: "Reg Safe", pncMachineId: null }, target.owner, key);
    expect(await create(target, { category: "Reg Safe", pncMachineId: null }, target.owner, key)).toEqual(first);
    await expectMappedStatus(create(target, {
      category: "Reg Safe", pncMachineId: null,
      amount: { currency: "USD", minorUnits: "101" }
    }, target.owner, key), 409);
    const residue = await inspector.query<{ records: number; audits: number; outbox: number }>(
      `SELECT
         (SELECT count(*)::int FROM bm.operation_records WHERE tenant_id=$1 AND id=$2) AS records,
         (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1 AND record_id=$2) AS audits,
         (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2) AS outbox`,
      [target.tenantId, first.id]
    );
    expect(residue.rows[0]).toEqual({ records: 1, audits: 1, outbox: 1 });
  });

  it("allows writes with or without current published-shift coverage", async () => {
    const target = await fixture("shift-authority", "UTC");
    const inside = await assignedActor(target, "bm012-inside", "employee");
    const before = await assignedActor(target, "bm012-before", "employee");
    const after = await assignedActor(target, "bm012-after", "employee");
    for (const actor of [inside, before, after]) {
      await grant(target, actor.membershipId, ["view", "create"]);
      await scheduleGrant(target, actor.membershipId);
    }
    const now = Math.floor(Date.now() / 1000) * 1000;
    const assignmentIds = await publishAssignments(target, [
      { actor: inside, startsAt: new Date(now - 10 * 60_000), endsAt: new Date(now + 10 * 60_000) },
      { actor: before, startsAt: new Date(now + 15 * 60_000), endsAt: new Date(now + 45 * 60_000) },
      { actor: after, startsAt: new Date(now - 45 * 60_000), endsAt: new Date(now - 15 * 60_000) }
    ]);
    const insideAssignment = assignmentIds[0];
    if (insideAssignment === undefined) throw new Error("Inside assignment fixture missing.");
    await expect(create(target, {
      occurredAt: new Date(now).toISOString(),
      shiftAssignmentId: insideAssignment,
      category: "Reg Safe",
      pncMachineId: null
    }, inside)).resolves.toMatchObject({ original_author_id: inside.membershipId });
    for (const actor of [before, after]) {
      await expect(create(target, {
        occurredAt: new Date(now).toISOString(),
        category: "Reg Safe",
        pncMachineId: null
      }, actor)).resolves.toMatchObject({ original_author_id: actor.membershipId });
    }
  });

  it("keeps Operations writes independent from temporary-coverage revoke and expiry", async () => {
    const target = await fixture("temporary-coverage");
    const covered = await assignedActor(target, "bm012-covered", "employee");
    await grant(target, covered.membershipId, ["view", "create"]);
    await scheduleGrant(target, covered.membershipId);
    const coverage = await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      subjectMembershipId: covered.membershipId,
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      actions: ["view", "create"],
      fields: ["operations.*"],
      reason: "Synthetic BM-012 coverage",
      idempotencyKey: randomUUID()
    });
    await expect(create(target, {
      occurredAt: new Date().toISOString(), category: "Reg Safe", pncMachineId: null
    }, covered)).resolves.toMatchObject({ shift_assignment_id: null });
    await revokeTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      temporaryCoverageGrantId: coverage.temporaryCoverageGrantId,
      expectedVersion: coverage.version,
      reason: "Synthetic revoke",
      idempotencyKey: randomUUID()
    });
    await expect(create(target, {
      occurredAt: new Date().toISOString(), category: "Reg Safe", pncMachineId: null
    }, covered)).resolves.toMatchObject({ original_author_id: covered.membershipId });

    const expiring = await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      subjectMembershipId: covered.membershipId,
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: new Date(Date.now() + 150).toISOString(),
      actions: ["view", "create"],
      fields: ["operations.*"],
      reason: "Synthetic expiring coverage",
      idempotencyKey: randomUUID()
    });
    expect(expiring.temporaryCoverageGrantId).toBeTruthy();
    await delay(200);
    await expect(create(target, {
      occurredAt: new Date().toISOString(), category: "Reg Safe", pncMachineId: null
    }, covered)).resolves.toMatchObject({ original_author_id: covered.membershipId });
  });

  it("allows owner and delegated manager but denies an ungranted manager", async () => {
    const target = await fixture("manager-owner");
    const allowed = await assignedActor(target, "bm012-manager-allowed", "manager");
    const denied = await assignedActor(target, "bm012-manager-denied", "manager");
    await grant(target, allowed.membershipId, ["create"]);
    await expect(create(target, { category: "Liquid Cash", pncMachineId: null }))
      .resolves.toMatchObject({ category: "Liquid Cash" });
    await expect(create(target, { category: "Reg Safe", pncMachineId: null }, allowed))
      .resolves.toMatchObject({ original_author_id: allowed.membershipId });
    await expectMappedStatus(create(target, { category: "Reg Safe", pncMachineId: null }, denied), 403);
  });

  it("enforces READ_ONLY/FULL support scope and current grant/admin freshness", async () => {
    const target = await fixture("support");
    const readOnly = await supportGrant(target, "READ_ONLY", ["view"]);
    await expectMappedStatus(create(target, { category: "Reg Safe", pncMachineId: null }, readOnly), 403);
    const full = await supportGrant(target, "FULL", ["view", "create"]);
    const created = await create(target, { category: "Liquid Cash", pncMachineId: null }, full);
    expect(created.original_author_id).toBe(full.administratorId);
    await revokeSupportGrant(pool, {
      sessionId: target.owner.sessionId,
      grantId: full.supportGrantId,
      expectedVersion: full.grantVersion,
      notes: "Synthetic BM-012 revoke",
      idempotencyKey: randomUUID()
    });
    await expectMappedStatus(create(target, { category: "Reg Safe", pncMachineId: null }, full), 403);
    await inspector.query(
      "UPDATE bm_auth.platform_administrators SET status='suspended' WHERE user_id=$1",
      [readOnly.administratorId]
    );
    await expect(getSafeDropApplication(pool, {
      sessionId: readOnly.sessionId,
      supportGrantId: readOnly.supportGrantId,
      locationId: target.locationId,
      recordId: created.id
    })).resolves.toBeNull();
  });

  it("maps machine, currency, evidence, and exact storage validation without leaking internals", async () => {
    const target = await fixture("semantic-negatives");
    const foreign = await fixture("semantic-negatives-foreign");
    const futureMachine = randomUUID();
    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      `INSERT INTO bm.pnc_machines
         (tenant_id,id,location_id,label,external_reference,active_from)
       VALUES ($1,$2,$3,'Future machine','future','2030-01-01T00:00:00Z')`,
      [target.tenantId, futureMachine, target.locationId]
    ));
    const cases: readonly Partial<SafeDropCreateCommand>[] = [
      { pncMachineId: randomUUID() },
      { pncMachineId: foreign.machineId },
      { pncMachineId: futureMachine },
      { amount: { currency: "EUR", minorUnits: "100" } }
    ];
    for (const invalid of cases) await expectMappedStatus(create(target, invalid), 422);
    await expectMappedStatus(create(target, { evidenceIds: [randomUUID()] }), 404);
    await expectMappedStatus(Promise.resolve().then(() => create(target, {
      amount: { currency: "USD", minorUnits: "9223372036854775808" }
    })), 422);
    const response = operationsDatabaseError({ code: "BM422", message: "private SQL" }, "create");
    expect(JSON.stringify(await response.json())).not.toContain("private SQL");
  });
});

describe("V1 Safe Drop immutable transaction lifecycle", () => {
  it("corrects, replays, cancels, retains history/evidence, and rediscovers cancelled rows", async () => {
    const target = await fixture("v1-safe-lifecycle");
    const evidenceId = await cleanEvidence(target);
    const created = await create(target, {
      category: "Reg Safe", pncMachineId: null, evidenceIds: [evidenceId],
      notes: "Original count", amount: { currency: "USD", minorUnits: "100" }
    });
    const correctionKey = randomUUID();
    const correction = await correctSafeDropApplication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId,
      recordId: created.id,
      body: {
        expectedVersion: created.version,
        occurredAt: "2026-09-18T11:00:00-04:00",
        notes: "Corrected count", evidenceIds: [evidenceId],
        category: "Liquid Cash", amount: { currency: "USD", minorUnits: "125" },
        pncMachineId: null
      },
      idempotencyKey: correctionKey
    });
    expect(validateSafeDropMutationResult(correction),
      JSON.stringify(validateSafeDropMutationResult.errors)).toBe(true);
    const corrected = correction.safe_drop as Record<string, unknown>;
    expect(corrected).toMatchObject({
      id: created.id, version: 2, revision_number: 2, status: "active",
      original_author_id: created.original_author_id, created_at: created.created_at,
      editable_until: created.editable_until,
      correction_deadline_at: created.editable_until,
      category: "Liquid Cash", amount: { currency: "USD", minor_units: "125" },
      evidence_ids: [evidenceId]
    });
    await expect(correctSafeDropApplication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId,
      recordId: created.id,
      body: {
        expectedVersion: created.version,
        occurredAt: "2026-09-18T11:00:00-04:00", notes: "Corrected count",
        evidenceIds: [evidenceId], category: "Liquid Cash",
        amount: { currency: "USD", minorUnits: "125" }, pncMachineId: null
      }, idempotencyKey: correctionKey
    })).resolves.toEqual(correction);
    await expect(correctSafeDrop(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId,
      recordId: created.id, expectedVersion: 1,
      occurredAt: "2026-09-18T11:00:00-04:00", category: "Reg Safe",
      amount: { currency: "USD", minorUnits: "130" }, pncMachineId: null,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ conflictKind: "STATE_CONFLICT" });

    const cancellationKey = randomUUID();
    const cancelled = await cancelSafeDropApplication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId,
      recordId: created.id,
      body: { expectedVersion: 2, cancellationReason: "Duplicate Safe Drop entered in error." },
      idempotencyKey: cancellationKey
    });
    expect(validateSafeDropMutationResult(cancelled),
      JSON.stringify(validateSafeDropMutationResult.errors)).toBe(true);
    expect(cancelled.safe_drop).toMatchObject({
      id: created.id, version: 3, status: "cancelled",
      is_active_for_operational_totals: false,
      evidence_ids: [evidenceId],
      cancellation: { reason: "Duplicate Safe Drop entered in error." }
    });
    await expect(cancelSafeDrop(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId,
      recordId: created.id, expectedVersion: 2,
      cancellationReason: "Duplicate Safe Drop entered in error.",
      idempotencyKey: cancellationKey
    })).resolves.toMatchObject({ safeDrop: { id: created.id, status: "cancelled" } });
    await expect(correctSafeDrop(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId,
      recordId: created.id, expectedVersion: 3,
      occurredAt: "2026-09-18T11:00:00-04:00", category: "Reg Safe",
      amount: { currency: "USD", minorUnits: "140" }, pncMachineId: null,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ conflictKind: "STATE_CONFLICT" });

    const active = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId,
      businessDate: "2026-09-18", status: "active"
    });
    expect(active.items).toEqual([]);
    expect(active.totals.total.minorUnits).toBe("0");
    const cancelledPage = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId,
      businessDate: "2026-09-18", status: "cancelled"
    });
    expect(cancelledPage.items).toHaveLength(1);
    expect(cancelledPage.items[0]).toMatchObject({ id: created.id, status: "cancelled", version: 3 });
    expect(JSON.stringify(cancelledPage)).not.toContain("Duplicate Safe Drop entered in error.");
    expect(cancelledPage.totals.total.minorUnits).toBe("0");
    const all = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId,
      businessDate: "2026-09-18", status: "all"
    });
    expect(all.items).toHaveLength(1);
    expect(all.totals.total.minorUnits).toBe("0");
    const detail = await getSafeDropApplication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId, recordId: created.id
    });
    expect(detail).toMatchObject({
      id: created.id, status: "cancelled",
      cancellation: { reason: "Duplicate Safe Drop entered in error." },
      capabilities: { can_correct: false, can_cancel: false }
    });
    const history = await listSafeDropRevisions(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId, recordId: created.id
    });
    expect(history?.items.map((revision) => revision.transition)).toEqual([
      "created", "corrected", "cancelled"
    ]);
    expect(history?.items.every((revision) => revision.safe_drop.evidenceIds.includes(evidenceId))).toBe(true);
  });

  it("allows one winner for a genuine correction/cancellation race with no partial loser effects", async () => {
    const target = await fixture("v1-safe-race");
    const created = await create(target, { category: "Reg Safe", pncMachineId: null });
    const [correction,cancellation] = await Promise.allSettled([
      correctSafeDrop(pool, {
        sessionId: target.owner.sessionId, locationId: target.locationId,
        recordId: created.id, expectedVersion: 1, occurredAt: "2026-09-17T12:30:00-04:00",
        category: "Reg Safe", amount: { currency: "USD", minorUnits: "110" },
        pncMachineId: null, idempotencyKey: randomUUID()
      }),
      cancelSafeDrop(pool, {
        sessionId: target.owner.sessionId, locationId: target.locationId,
        recordId: created.id, expectedVersion: 1, cancellationReason: "Race cancellation",
        idempotencyKey: randomUUID()
      })
    ]);
    expect([correction.status,cancellation.status].toSorted()).toEqual(["fulfilled","rejected"]);
    const facts = await inspector.query<{
      revisions:number; audits:number; outbox:number; commands:number;
    }>(`SELECT
      (SELECT count(*)::int FROM bm.operation_record_revisions WHERE tenant_id=$1 AND operation_record_id=$2) AS revisions,
      (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1 AND record_id=$2) AS audits,
      (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2) AS outbox,
      (SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1 AND response->>'recordId'=$2::text) AS commands`,
      [target.tenantId,created.id]);
    expect(facts.rows[0]).toEqual({ revisions: 2, audits: 2, outbox: 2, commands: 1 });
  });

  it("enforces employee own/edit/live access and separate cancellation permission on command and replay", async () => {
    const target=await fixture("v1-safe-employee","UTC");
    const employee=await assignedActor(target,"v1-safe-employee-author","employee");
    const other=await assignedActor(target,"v1-safe-other-employee","employee");
    const employeeGrantId=await grant(target,employee.membershipId,["view","create","edit"]);
    await grant(target,other.membershipId,["view","edit"]);
    await scheduleGrant(target,employee.membershipId);await scheduleGrant(target,other.membershipId);
    const now=Math.floor(Date.now()/1000)*1000;
    const assignments=await publishAssignments(target,[
      {actor:employee,startsAt:new Date(now-10*60_000),endsAt:new Date(now+10*60_000)},
      {actor:other,startsAt:new Date(now-10*60_000),endsAt:new Date(now+10*60_000)}
    ]);
    const assignmentId=assignments[0];
    if(assignmentId===undefined)throw new Error("Employee assignment missing.");
    const created=await create(target,{occurredAt:new Date(now).toISOString(),
      shiftAssignmentId:assignmentId,category:"Reg Safe",pncMachineId:null},employee);
    const correctionKey=randomUUID();
    const correctionInput={sessionId:employee.sessionId,locationId:target.locationId,
      recordId:created.id,expectedVersion:1,occurredAt:new Date(now+1000).toISOString(),
      category:"Reg Safe" as const,amount:{currency:"USD",minorUnits:"101"},
      pncMachineId:null,idempotencyKey:correctionKey};
    await expect(correctSafeDrop(pool,correctionInput)).resolves.toMatchObject({
      safeDrop:{id:created.id,version:2,originalAuthorId:employee.membershipId,
        editableUntil:created.editable_until}
    });
    await expect(correctSafeDrop(pool,{...correctionInput,sessionId:other.sessionId,
      expectedVersion:2,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"42501"});
    const foreign=await fixture("v1-safe-foreign","UTC");
    await expect(correctSafeDrop(pool,{...correctionInput,sessionId:foreign.owner.sessionId,
      expectedVersion:2,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"42501"});
    await expect(cancelSafeDrop(pool,{sessionId:employee.sessionId,locationId:target.locationId,
      recordId:created.id,expectedVersion:2,cancellationReason:"Employee correction was duplicate",
      idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"42501"});
    await revokePermission(pool,{tenantId:target.tenantId,actorUserId:target.owner.userId,
      grantId:employeeGrantId,expectedVersion:1,idempotencyKey:randomUUID()});
    await expect(correctSafeDrop(pool,correctionInput)).rejects.toMatchObject({code:"42501"});
    await grant(target,employee.membershipId,["view","create","edit","cancel"]);
    await expect(cancelSafeDrop(pool,{sessionId:employee.sessionId,locationId:target.locationId,
      recordId:created.id,expectedVersion:2,cancellationReason:"Employee correction was duplicate",
      idempotencyKey:randomUUID()})).resolves.toMatchObject({
        safeDrop:{id:created.id,status:"cancelled",originalAuthorId:employee.membershipId}
      });
  });

  it("closes employee/manager correction exactly at 36 elapsed hours and preserves owner authority", async () => {
    const target=await fixture("v1-safe-boundary","UTC");
    const employee=await assignedActor(target,"v1-safe-boundary-employee","employee");
    const manager=await assignedActor(target,"v1-safe-boundary-manager","manager");
    await grant(target,employee.membershipId,["view","create","edit"]);
    await grant(target,manager.membershipId,["view","edit"]);
    await scheduleGrant(target,employee.membershipId);
    const now=Math.floor(Date.now()/1000)*1000;
    const assignments=await publishAssignments(target,[{
      actor:employee,startsAt:new Date(now-10*60_000),endsAt:new Date(now+10*60_000)
    }]);
    const assignmentId=assignments[0];if(assignmentId===undefined)throw new Error("Boundary assignment missing.");
    await create(target,{occurredAt:new Date(now).toISOString(),
      shiftAssignmentId:assignmentId,category:"Reg Safe",pncMachineId:null},employee);
    const firstSaved=new Date(now-36*60*60_000).toISOString();
    const authority=async(actor:Actor,role:"employee"|"manager"|"primary_owner",instantExpression:string)=>
      (await inspector.query<{allowed:boolean}>(`SELECT COALESCE((bm.safe_drop_mutation_authority(
        $1,$2,$3,$4,NULL,$5,'tenant_membership',$6,$7::timestamptz,'edit',
        $7::timestamptz + ${instantExpression}
      )->>'allowed')::boolean,false) AS allowed`,[
        target.tenantId,actor.userId,actor.membershipId,role,target.locationId,
        employee.membershipId,firstSaved
      ])).rows[0]?.allowed;
    await expect(authority(employee,"employee","interval '36 hours' - interval '1 microsecond'"))
      .resolves.toBe(true);
    await expect(authority(manager,"manager","interval '36 hours' - interval '1 microsecond'"))
      .resolves.toBe(true);
    await expect(authority(employee,"employee","interval '36 hours'"))
      .resolves.toBe(false);
    await expect(authority(manager,"manager","interval '36 hours'"))
      .resolves.toBe(false);
    await expect(authority(target.owner,"primary_owner","interval '36 hours'"))
      .resolves.toBe(true);
  });
});

describe("BM-012 Safe Drop application get and list", () => {
  it("gets an authorized record and non-discloses unknown, wrong-location, and foreign-tenant IDs", async () => {
    const target = await fixture("get-nondisclosure");
    const foreign = await fixture("get-nondisclosure-foreign");
    const created = await create(target);
    await expect(getSafeDropApplication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId, recordId: created.id
    })).resolves.toMatchObject({ ...created, capabilities: { can_correct: true, can_cancel: true } });
    for (const input of [
      { sessionId: target.owner.sessionId, locationId: target.locationId, recordId: randomUUID() },
      { sessionId: target.owner.sessionId, locationId: target.otherLocationId, recordId: created.id },
      { sessionId: foreign.owner.sessionId, locationId: foreign.locationId, recordId: created.id }
    ]) await expect(getSafeDropApplication(pool, input)).resolves.toBeNull();
    expect(validateSafeDrop(created), JSON.stringify(validateSafeDrop.errors)).toBe(true);
  });

  it("rechecks exact-location employee GET authority and current permission revocation", async () => {
    const target = await fixture("get-live", "UTC");
    const live = await assignedActor(target, "bm012-get-live", "employee");
    const outside = await assignedActor(target, "bm012-get-outside", "employee");
    const liveGrantId = await grant(target, live.membershipId, ["view", "create"]);
    await grant(target, outside.membershipId, ["view"]);
    await scheduleGrant(target, live.membershipId);
    await scheduleGrant(target, outside.membershipId);
    const now = Math.floor(Date.now() / 1000) * 1000;
    const assignmentIds = await publishAssignments(target, [
      { actor: live, startsAt: new Date(now - 10 * 60_000), endsAt: new Date(now + 10 * 60_000) },
      {
        actor: outside,
        startsAt: new Date(now - 3 * 60 * 60_000),
        endsAt: new Date(now - 2 * 60 * 60_000)
      }
    ]);
    const liveAssignment = assignmentIds[0];
    if (liveAssignment === undefined) throw new Error("Live assignment fixture missing.");
    const created = await create(target, {
      occurredAt: new Date(now).toISOString(),
      shiftAssignmentId: liveAssignment,
      category: "Reg Safe",
      pncMachineId: null
    }, live);
    await expect(getSafeDropApplication(pool, {
      sessionId: live.sessionId, locationId: target.locationId, recordId: created.id
    })).resolves.toMatchObject({ ...created, capabilities: { can_cancel: false } });
    await expect(getSafeDropApplication(pool, {
      sessionId: outside.sessionId, locationId: target.locationId, recordId: created.id
    })).resolves.toMatchObject({ ...created, capabilities: { can_correct: false, can_cancel: false } });
    await revokePermission(pool, {
      tenantId: target.tenantId,
      actorUserId: target.owner.userId,
      grantId: liveGrantId,
      expectedVersion: 1,
      idempotencyKey: randomUUID()
    });
    await expect(getSafeDropApplication(pool, {
      sessionId: live.sessionId, locationId: target.locationId, recordId: created.id
    })).resolves.toBeNull();
  });

  it("returns AT-08 full-day totals on every stable page with no duplicate tied keys", async () => {
    const target = await fixture("at08-pages");
    const occurredAt = "2026-09-17T12:00:00-04:00";
    for (const [category, minorUnits] of [
      ["PNC Safe", "90000"], ["Reg Safe", "50000"],
      ["PNC Safe", "75000"], ["Liquid Cash", "20000"]
    ] as const) {
      await create(target, {
        occurredAt,
        category,
        amount: { currency: "USD", minorUnits },
        pncMachineId: category === "PNC Safe" ? target.machineId : null
      });
    }
    const first = await listSafeDropsApplication(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      limit: 2
    });
    const secret = "synthetic-safe-drop-integration-cursor-secret-32-bytes";
    const scope: SafeDropCursorScope = {
      actorUserId: target.owner.userId,
      sessionId: target.owner.sessionId,
      tenantId: target.tenantId,
      locationId: target.locationId,
      supportGrantId: null,
      businessDate: "2026-09-17"
    };
    const firstKey = first.foundation.nextKey;
    if (firstKey === null) throw new Error("AT-08 first page cursor fixture missing.");
    const cursorValue = encodeSafeDropCursor(secret, scope, {
      snapshotId: first.foundation.snapshotId,
      asOf: first.foundation.asOf,
      limit: 2,
      after: firstKey
    });
    const cursor = parseSafeDropCursor(cursorValue, secret, scope);
    if (cursor === null) throw new Error("AT-08 cursor did not round-trip.");
    const second = await listSafeDropsApplication(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      limit: cursor.limit,
      continuation: {
        snapshotId: cursor.snapshotId,
        asOf: cursor.asOf,
        after: cursor.after
      }
    });
    const firstPublic = first.project(cursorValue);
    const secondPublic = second.project(null);
    for (const page of [firstPublic, secondPublic]) {
      expect(page.safe_drop_totals).toMatchObject({
        snapshot_id: first.foundation.snapshotId,
        as_of: first.foundation.asOf,
        pnc_safe: { currency: "USD", minor_units: "165000" },
        reg_safe: { currency: "USD", minor_units: "50000" },
        liquid_cash: { currency: "USD", minor_units: "20000" },
        total: { currency: "USD", minor_units: "235000" }
      });
      expect(validateSafeDropPage(page), JSON.stringify(validateSafeDropPage.errors)).toBe(true);
    }
    const ids = [...firstPublic.items, ...secondPublic.items].map((item) => item.id);
    expect(new Set(ids).size).toBe(4);
    expect(ids).toHaveLength(4);
  });

  it("keeps an old cursor coherent after a create while a fresh read selects a newer snapshot", async () => {
    const target = await fixture("snapshot-continuation");
    for (const minorUnits of ["100", "200", "300"]) {
      await create(target, {
        category: "Reg Safe", pncMachineId: null,
        amount: { currency: "USD", minorUnits }
      });
    }
    const first = await listSafeDropsApplication(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      limit: 1
    });
    const key = first.foundation.nextKey;
    if (key === null) throw new Error("Snapshot continuation key missing.");
    await create(target, {
      category: "Reg Safe", pncMachineId: null,
      amount: { currency: "USD", minorUnits: "400" }
    });
    const oldSecond = await listSafeDropsApplication(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      limit: 1,
      continuation: {
        snapshotId: first.foundation.snapshotId,
        asOf: first.foundation.asOf,
        after: key
      }
    });
    expect(oldSecond.foundation.snapshotId).toBe(first.foundation.snapshotId);
    expect(oldSecond.foundation.totals.total.minorUnits).toBe("600");
    const fresh = await listSafeDropsApplication(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      limit: 100
    });
    expect(fresh.foundation.snapshotId).not.toBe(first.foundation.snapshotId);
    expect(fresh.foundation.items).toHaveLength(4);
    expect(fresh.foundation.totals.total.minorUnits).toBe("1000");
  });

  it("returns an authorized empty day with explicit zero totals in frozen currency", async () => {
    const target = await fixture("empty-day");
    const page = await listSafeDropsApplication(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-20",
      limit: 50
    });
    const result = page.project(null);
    expect(result.items).toEqual([]);
    expect(result.next_cursor).toBeNull();
    expect(result.safe_drop_totals).toMatchObject({
      pnc_safe: { currency: "USD", minor_units: "0" },
      reg_safe: { currency: "USD", minor_units: "0" },
      liquid_cash: { currency: "USD", minor_units: "0" },
      total: { currency: "USD", minor_units: "0" }
    });
    expect(validateSafeDropPage(result), JSON.stringify(validateSafeDropPage.errors)).toBe(true);
  });
});
