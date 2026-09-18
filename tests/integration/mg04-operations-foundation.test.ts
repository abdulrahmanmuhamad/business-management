import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { QueryResult } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  approveOrExtendSupportGrant,
  assignLocation,
  createDatabasePool,
  createScheduleVersion,
  createSafeDrop,
  createTemporaryCoverageGrantForSubject,
  createTenantFoundation,
  delegatePermission,
  getSafeDrop,
  listSafeDrops,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  requestSupportGrant,
  revokeSupportGrant,
  withApplicationTransaction,
  withTenantTransaction,
  type CreateSafeDropInput,
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const testMigrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (testDatabaseUrl === undefined || testMigrationDatabaseUrl === undefined) {
  throw new Error("MG-04 integration tests require isolated test database URLs.");
}
const pool = createDatabasePool(testDatabaseUrl);
const inspector = createDatabasePool(testMigrationDatabaseUrl);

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

function createInput(
  target: Fixture,
  overrides: Partial<CreateSafeDropInput> = {}
): CreateSafeDropInput {
  return {
    sessionId: target.owner.sessionId,
    locationId: target.locationId,
    occurredAt: "2026-09-17T12:00:00-04:00",
    shiftAssignmentId: null,
    category: "PNC Safe",
    amount: { currency: "USD", minorUnits: "100" },
    pncMachineId: target.machineId,
    idempotencyKey: randomUUID(),
    ...overrides
  };
}

async function employee(target: Fixture, label: string): Promise<Actor> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role: "employee",
    idempotencyKey: randomUUID()
  });
  const employeeLocationId = await assignLocation(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    membershipId,
    locationId: target.locationId,
    role: "employee",
    activeFrom: "2020-01-01",
    idempotencyKey: randomUUID()
  });
  return {
    userId,
    membershipId,
    employeeLocationId,
    sessionId: await session(userId, target.tenantId)
  };
}

async function manager(target: Fixture, label: string): Promise<Actor> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role: "manager",
    idempotencyKey: randomUUID()
  });
  const employeeLocationId = await assignLocation(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    membershipId,
    locationId: target.locationId,
    role: "manager",
    activeFrom: "2020-01-01",
    idempotencyKey: randomUUID()
  });
  return {
    userId,
    membershipId,
    employeeLocationId,
    sessionId: await session(userId, target.tenantId)
  };
}

async function grant(
  target: Fixture,
  subjectMembershipId: string,
  feature: "operations" | "schedules",
  actions: readonly ("view" | "create")[]
): Promise<string> {
  return delegatePermission(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectMembershipId,
    grant: {
      locationId: target.locationId,
      feature,
      actions,
      fields: ["operations.*"],
      canDelegate: false
    },
    idempotencyKey: randomUUID()
  });
}

async function cleanEvidence(target: Fixture): Promise<string> {
  const evidenceId = randomUUID();
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query("SET CONSTRAINTS ALL DEFERRED");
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
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return evidenceId;
}

async function cancelAsFixture(target: Fixture, recordId: string): Promise<void> {
  const revisionId = randomUUID();
  const commandId = randomUUID();
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query("SET CONSTRAINTS ALL DEFERRED");
    await client.query(
      `INSERT INTO bm.operation_record_revisions
         (tenant_id,id,location_id,operation_record_id,version,predecessor_revision_id,
          actor_user_id,actor_kind,support_grant_id,saved_at,state,change,business_day_id,
          occurred_at,source_utc_offset_minutes,employee_location_assignment_id,
          permission_grant_id,permission_grant_version,work_authority_kind,
          work_authority_id,work_authority_version,asserted_shift_assignment_id,command_id,notes)
       SELECT revision.tenant_id,$3,revision.location_id,revision.operation_record_id,2,revision.id,
              revision.actor_user_id,revision.actor_kind,revision.support_grant_id,
              statement_timestamp(),'cancelled','cancelled',revision.business_day_id,
              revision.occurred_at,revision.source_utc_offset_minutes,
              revision.employee_location_assignment_id,revision.permission_grant_id,
              revision.permission_grant_version,revision.work_authority_kind,
              revision.work_authority_id,revision.work_authority_version,
              revision.asserted_shift_assignment_id,$4,revision.notes
         FROM bm.operation_record_revisions AS revision
        WHERE revision.tenant_id=$1 AND revision.operation_record_id=$2 AND revision.version=1`,
      [target.tenantId, recordId, revisionId, commandId]
    );
    await client.query(
      `INSERT INTO bm.safe_drop_revisions
         (tenant_id,operation_revision_id,operation_record_id,location_id,business_day_id,
          category,amount_minor_units,currency,occurred_at,pnc_machine_id,pnc_machine_version,
          pnc_machine_label_snapshot,pnc_machine_external_reference_snapshot,
          pnc_machine_active_from_snapshot,pnc_machine_active_until_snapshot)
       SELECT tenant_id,$3,operation_record_id,location_id,business_day_id,category,
              amount_minor_units,currency,occurred_at,pnc_machine_id,pnc_machine_version,
              pnc_machine_label_snapshot,pnc_machine_external_reference_snapshot,
              pnc_machine_active_from_snapshot,pnc_machine_active_until_snapshot
         FROM bm.safe_drop_revisions
        WHERE tenant_id=$1 AND operation_record_id=$2`,
      [target.tenantId, recordId, revisionId]
    );
    await client.query(
      `INSERT INTO bm.operation_revision_evidence
         (tenant_id,location_id,operation_revision_id,evidence_id,evidence_object_version)
       SELECT tenant_id,location_id,$3,evidence_id,evidence_object_version
         FROM bm.operation_revision_evidence
        WHERE tenant_id=$1 AND operation_revision_id=(
          SELECT id FROM bm.operation_record_revisions
           WHERE tenant_id=$1 AND operation_record_id=$2 AND version=1
        )`,
      [target.tenantId, recordId, revisionId]
    );
    await client.query(
      `UPDATE bm.operation_records
          SET current_revision_id=$3,current_version=2,current_state='cancelled',
              updated_at=statement_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, recordId, revisionId]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function queueQuery<T extends Record<string, unknown>>(
  statement: string,
  parameters: readonly unknown[] = []
): Promise<QueryResult<T>> {
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    const result = await client.query<T>(statement, [...parameters]);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function unsafeCreateSafeDrop(
  target: Fixture,
  input: {
    readonly category: string;
    readonly currency: string;
    readonly minorUnits: string;
    readonly pncMachineId: string | null;
  }
): Promise<unknown> {
  return withApplicationTransaction(pool, async (client) => (await client.query(
    `SELECT bm.create_safe_drop(
       $1::uuid,NULL::uuid,$2::uuid,'2026-09-17T12:00:00-04:00'::timestamptz,
       -240::smallint,NULL::uuid,''::text,ARRAY[]::uuid[],$3::text,$4::text,
       $5::text,$6::uuid,$7::text
     ) AS result`,
    [target.owner.sessionId, target.locationId, input.category, input.currency,
      input.minorUnits, input.pncMachineId, randomUUID()]
  )).rows[0]?.result);
}

async function supportGrant(
  target: Fixture,
  mode: "READ_ONLY" | "FULL",
  actions: readonly ("view" | "create")[],
  windowMilliseconds = 30 * 60_000
): Promise<{
  readonly administratorId: string;
  readonly sessionId: string;
  readonly grantId: string;
  readonly grantVersion: number;
}> {
  const administratorId = await identity(`mg04-${mode.toLowerCase()}-administrator`);
  await pool.query(
    "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)",
    [administratorId]
  );
  const administratorRequestSession = await session(administratorId, null, null, "email_otp");
  const startsAt = new Date(Date.now() - 60_000).toISOString();
  const endsAt = new Date(Date.now() + windowMilliseconds).toISOString();
  const requested = await requestSupportGrant(pool, {
    sessionId: administratorRequestSession,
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
    grantId: approved.id,
    grantVersion: approved.version,
    sessionId: await session(administratorId, target.tenantId, approved.id, "email_otp")
  };
}

async function assertRejectedCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

beforeAll(async () => {
  expect((await inspector.query<{ server_version: string }>("SHOW server_version"))
    .rows[0]?.server_version).toContain("18.6");
});

afterAll(async () => {
  await Promise.all([pool.end(), inspector.end()]);
});

describe("MG-04 Operations Foundation business-day model", () => {
  it("uses a start-label cutoff, not midnight or the independent PNC cutoff", async () => {
    const target = await fixture("business-boundaries");
    const instants = [
      "2026-09-18T03:59:59.999-04:00",
      "2026-09-18T04:00:00-04:00",
      "2026-09-18T21:59:59.999-04:00",
      "2026-09-18T22:00:00-04:00"
    ];
    const result = await queueQuery<{ business_date: string }>(
      `SELECT derived.business_date::text
         FROM unnest($3::timestamptz[]) WITH ORDINALITY AS input(instant, position)
         CROSS JOIN LATERAL bm.operations_business_day_for_instant($1,$2,input.instant,false) AS derived
        ORDER BY input.position`,
      [target.tenantId, target.locationId, instants]
    );
    expect(result.rows.map((row) => row.business_date)).toEqual([
      "2026-09-17", "2026-09-18", "2026-09-18", "2026-09-18"
    ]);
  });

  it("treats exact 00:00 and 22:00 business cutoffs as half-open boundaries", async () => {
    const midnight = await fixture("midnight-boundary", "America/New_York", "00:00:00");
    const late = await fixture("late-boundary", "America/New_York", "22:00:00");
    const midnightRows = await queueQuery<{ business_date: string }>(
      `SELECT derived.business_date::text
         FROM unnest($3::timestamptz[]) WITH ORDINALITY AS input(instant, position)
         CROSS JOIN LATERAL bm.operations_business_day_for_instant($1,$2,input.instant,false) AS derived
        ORDER BY input.position`,
      [midnight.tenantId, midnight.locationId,
        ["2026-09-16T23:59:59.999-04:00", "2026-09-17T00:00:00-04:00"]]
    );
    expect(midnightRows.rows.map((row) => row.business_date)).toEqual([
      "2026-09-16", "2026-09-17"
    ]);
    const lateRows = await queueQuery<{ business_date: string }>(
      `SELECT derived.business_date::text
         FROM unnest($3::timestamptz[]) WITH ORDINALITY AS input(instant, position)
         CROSS JOIN LATERAL bm.operations_business_day_for_instant($1,$2,input.instant,false) AS derived
        ORDER BY input.position`,
      [late.tenantId, late.locationId, [
        "2026-09-17T21:59:59.999-04:00", "2026-09-17T22:00:00-04:00",
        "2026-09-18T21:59:59.999-04:00", "2026-09-18T22:00:00-04:00"
      ]]
    );
    expect(lateRows.rows.map((row) => row.business_date)).toEqual([
      "2026-09-16", "2026-09-17", "2026-09-17", "2026-09-18"
    ]);
  });

  it("resolves spring and fall boundaries independently instead of adding 24 hours", async () => {
    const target = await fixture("business-dst");
    const result = await queueQuery<{
      business_date: string;
      starts_at: string;
      ends_at: string;
      elapsed_hours: string;
    }>(
      `SELECT business_date::text,
              to_char(starts_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS') AS starts_at,
              to_char(ends_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS') AS ends_at,
              extract(epoch FROM (ends_at-starts_at))/3600 AS elapsed_hours
         FROM bm.operations_business_day_for_date($1,$2,'2026-03-07',false)
       UNION ALL
       SELECT business_date::text,
              to_char(starts_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS'),
              to_char(ends_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS'),
              extract(epoch FROM (ends_at-starts_at))/3600
         FROM bm.operations_business_day_for_date($1,$2,'2026-10-31',false)
       ORDER BY business_date`,
      [target.tenantId, target.locationId]
    );
    expect(result.rows).toEqual([
      {
        business_date: "2026-03-07", starts_at: "2026-03-07 09:00:00",
        ends_at: "2026-03-08 08:00:00", elapsed_hours: "23.0000000000000000"
      },
      {
        business_date: "2026-10-31", starts_at: "2026-10-31 08:00:00",
        ends_at: "2026-11-01 09:00:00", elapsed_hours: "25.0000000000000000"
      }
    ]);
  });
});

describe("MG-04 Operations Foundation Safe Drop commands and projections", () => {
  it("creates one immutable PNC record with exact evidence, provenance, audit, and outbox facts", async () => {
    const target = await fixture("create-projection");
    const evidenceId = await cleanEvidence(target);
    const input = createInput(target, {
      occurredAt: "2026-09-18T03:30:00-04:00",
      amount: { currency: "USD", minorUnits: "9223372036854775807" },
      evidenceIds: [evidenceId],
      notes: "sealed deposit"
    });
    const created = await createSafeDrop(pool, input);
    expect(created).toMatchObject({
      id: expect.any(String),
      tenantId: target.tenantId,
      locationId: target.locationId,
      version: 1,
      originalAuthorId: target.owner.membershipId,
      occurredAt: "2026-09-18T07:30:00+00:00",
      businessDate: "2026-09-17",
      shiftAssignmentId: null,
      sourceKind: "manual",
      status: "active",
      notes: "sealed deposit",
      evidenceIds: [evidenceId],
      category: "PNC Safe",
      amount: { currency: "USD", minorUnits: "9223372036854775807" },
      pncMachineId: target.machineId,
      auditId: expect.any(String),
      outboxEventId: expect.any(String),
      commandId: expect.any(String)
    });
    expect(Date.parse(created.editableUntil) - Date.parse(created.createdAt))
      .toBe(36 * 60 * 60 * 1000);
    await expect(getSafeDrop(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      recordId: created.id
    })).resolves.toMatchObject({ id: created.id, originalAuthorId: target.owner.membershipId });

    const facts = await queueQuery<{
      original_author_kind: string;
      actor_kind: string;
      source_utc_offset_minutes: number;
      pnc_machine_label_snapshot: string;
      evidence_object_version: number;
      audit_actor: string;
      audit_kind: string;
      audit_support: string | null;
      event_type: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT record.original_author_kind,revision.actor_kind,
              revision.source_utc_offset_minutes,safe_drop.pnc_machine_label_snapshot,
              evidence.evidence_object_version,audit.actor_id AS audit_actor,
              audit.actor_kind AS audit_kind,audit.support_grant_id AS audit_support,
              outbox.event_type,outbox.payload
         FROM bm.operation_records AS record
         JOIN bm.operation_record_revisions AS revision
           ON revision.tenant_id=record.tenant_id AND revision.id=record.current_revision_id
         JOIN bm.safe_drop_revisions AS safe_drop
           ON safe_drop.tenant_id=revision.tenant_id AND safe_drop.operation_revision_id=revision.id
         JOIN bm.operation_revision_evidence AS evidence
           ON evidence.tenant_id=revision.tenant_id AND evidence.operation_revision_id=revision.id
         JOIN bm.audit_events AS audit
           ON audit.tenant_id=record.tenant_id AND audit.id=$3
         JOIN bm.outbox_events AS outbox
           ON outbox.tenant_id=record.tenant_id AND outbox.id=$4
        WHERE record.tenant_id=$1 AND record.id=$2`,
      [target.tenantId, created.id, created.auditId, created.outboxEventId]
    );
    expect(facts.rows[0]).toMatchObject({
      original_author_kind: "tenant_membership",
      actor_kind: "user",
      source_utc_offset_minutes: -240,
      pnc_machine_label_snapshot: "Synthetic create-projection machine",
      evidence_object_version: 1,
      audit_actor: target.owner.userId,
      audit_kind: "user",
      audit_support: null,
      event_type: "operation.changed.v1",
      payload: {
        record_id: created.id,
        record_kind: "safe_drop",
        previous_version: null,
        new_version: 1,
        change: "created",
        affected_periods: [{
          location_id: target.locationId,
          business_date: "2026-09-17",
          pnc_window_id: null,
          pnc_machine_ids: [target.machineId]
        }]
      }
    });
    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      "UPDATE bm.pnc_machines SET label='Renamed after drop',version=version+1 WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, target.machineId]
    ));
    expect((await queueQuery<{ label: string }>(
      `SELECT pnc_machine_label_snapshot AS label FROM bm.safe_drop_revisions
        WHERE tenant_id=$1 AND operation_record_id=$2`,
      [target.tenantId, created.id]
    )).rows[0]?.label).toBe("Synthetic create-projection machine");
    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      `UPDATE bm.locations
          SET timezone='UTC',business_day_cutoff='06:00',currency='CAD',
              version=version+1,updated_at=statement_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, target.locationId]
    ));
    const retainedDay = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17"
    });
    expect(retainedDay.businessDay).toMatchObject({
      timezone: "America/New_York",
      businessDayCutoff: "04:00:00",
      currency: "USD",
      minorUnitPrecision: 2,
      locationConfigurationVersion: 1
    });
  });

  it("replays one command exactly, conflicts on changed payload, and separates distinct keys", async () => {
    const target = await fixture("idempotency");
    const key = randomUUID();
    const input = createInput(target, { idempotencyKey: key });
    const [first, parallelReplay] = await Promise.all([
      createSafeDrop(pool, input), createSafeDrop(pool, input)
    ]);
    expect(parallelReplay).toEqual(first);
    expect(await createSafeDrop(pool, input)).toEqual(first);
    await assertRejectedCode(createSafeDrop(pool, {
      ...input, amount: { currency: "USD", minorUnits: "101" }
    }), "BM409");
    const distinct = await createSafeDrop(pool, { ...input, idempotencyKey: randomUUID() });
    expect(distinct.id).not.toBe(first.id);
    expect(distinct.economicEventId).not.toBe(first.economicEventId);
    const counts = await queueQuery<{ records: number; events: number; audits: number; outbox: number }>(
      `SELECT
         (SELECT count(*)::int FROM bm.operation_records WHERE tenant_id=$1) AS records,
         (SELECT count(*)::int FROM bm.economic_events WHERE tenant_id=$1) AS events,
         (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1 AND record_type='safe_drop') AS audits,
         (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_type='safe_drop') AS outbox`,
      [target.tenantId]
    );
    expect(counts.rows[0]).toEqual({ records: 2, events: 2, audits: 2, outbox: 2 });
  });

  it("rejects unavailable/cross-location machines without leaking a usable record", async () => {
    const target = await fixture("machine-validation");
    const foreignMachineId = randomUUID();
    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      `INSERT INTO bm.pnc_machines
         (tenant_id,id,location_id,label,active_from)
       VALUES ($1,$2,$3,'other machine','2020-01-01T00:00:00Z')`,
      [target.tenantId, foreignMachineId, target.otherLocationId]
    ));
    await assertRejectedCode(createSafeDrop(pool, createInput(target, {
      pncMachineId: foreignMachineId
    })), "BM422");
    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      "UPDATE bm.pnc_machines SET active_until='2026-01-01T00:00:00Z' WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, target.machineId]
    ));
    await assertRejectedCode(createSafeDrop(pool, createInput(target)), "BM422");
    expect((await queueQuery(
      "SELECT count(*)::int AS count FROM bm.operation_records WHERE tenant_id=$1",
      [target.tenantId]
    )).rows[0]?.count).toBe(0);
  });

  it("enforces money, currency, and category/machine invariants inside PostgreSQL", async () => {
    const target = await fixture("database-validation");
    const foreign = await fixture("database-validation-foreign");
    for (const minorUnits of ["0", "-1", "1.2", "1e3", "9223372036854775808"]) {
      await assertRejectedCode(unsafeCreateSafeDrop(target, {
        category: "Reg Safe", currency: "USD", minorUnits, pncMachineId: null
      }), "BM422");
    }
    await assertRejectedCode(unsafeCreateSafeDrop(target, {
      category: "Reg Safe", currency: "EUR", minorUnits: "1", pncMachineId: null
    }), "BM422");
    await assertRejectedCode(unsafeCreateSafeDrop(target, {
      category: "PNC Safe", currency: "USD", minorUnits: "1", pncMachineId: null
    }), "BM422");
    await assertRejectedCode(unsafeCreateSafeDrop(target, {
      category: "Reg Safe", currency: "USD", minorUnits: "1", pncMachineId: target.machineId
    }), "BM422");
    await assertRejectedCode(unsafeCreateSafeDrop(target, {
      category: "PNC Safe", currency: "USD", minorUnits: "1", pncMachineId: foreign.machineId
    }), "BM422");
  });

  it("keeps full-day totals independent of page size and binds continuation to one snapshot", async () => {
    const target = await fixture("snapshot-totals");
    for (const input of [
      createInput(target, { occurredAt: "2026-09-17T10:00:00-04:00", amount: { currency: "USD", minorUnits: "90000" } }),
      createInput(target, { occurredAt: "2026-09-17T11:00:00-04:00", category: "Reg Safe", amount: { currency: "USD", minorUnits: "50000" }, pncMachineId: null }),
      createInput(target, { occurredAt: "2026-09-17T12:00:00-04:00", amount: { currency: "USD", minorUnits: "75000" } }),
      createInput(target, { occurredAt: "2026-09-17T13:00:00-04:00", category: "Liquid Cash", amount: { currency: "USD", minorUnits: "20000" }, pncMachineId: null })
    ]) await createSafeDrop(pool, input);

    const first = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      limit: 2
    });
    expect(first.items).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    expect(first.nextKey).not.toBeNull();
    expect(first.totals).toEqual({
      businessDate: "2026-09-17",
      asOf: first.asOf,
      snapshotId: first.snapshotId,
      pncSafe: { currency: "USD", minorUnits: "165000" },
      regSafe: { currency: "USD", minorUnits: "50000" },
      liquidCash: { currency: "USD", minorUnits: "20000" },
      total: { currency: "USD", minorUnits: "235000" }
    });

    await createSafeDrop(pool, createInput(target, {
      occurredAt: "2026-09-17T14:00:00-04:00",
      category: "Reg Safe",
      amount: { currency: "USD", minorUnits: "40000" },
      pncMachineId: null
    }));
    if (first.nextKey === null) throw new Error("Expected keyset continuation.");
    const second = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      limit: 2,
      continuation: { snapshotId: first.snapshotId, asOf: first.asOf, after: first.nextKey }
    });
    expect(second.items).toHaveLength(2);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(second.asOf).toBe(first.asOf);
    expect(second.totals).toEqual(first.totals);

    const fresh = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      limit: 100
    });
    expect(fresh.items).toHaveLength(5);
    expect(fresh.snapshotId).not.toBe(first.snapshotId);
    expect(fresh.totals.total.minorUnits).toBe("275000");

    await assertRejectedCode(listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      continuation: { snapshotId: randomUUID(), asOf: first.asOf }
    }), "BM409");
  });

  it("returns explicit empty-day zeros and reconstructs active state at a bound snapshot", async () => {
    const target = await fixture("active-snapshot");
    const empty = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-16"
    });
    expect(empty.items).toEqual([]);
    expect(empty.totals).toMatchObject({
      pncSafe: { currency: "USD", minorUnits: "0" },
      regSafe: { currency: "USD", minorUnits: "0" },
      liquidCash: { currency: "USD", minorUnits: "0" },
      total: { currency: "USD", minorUnits: "0" }
    });

    const created = await createSafeDrop(pool, createInput(target));
    const beforeCancel = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17"
    });
    await cancelAsFixture(target, created.id);
    const bound = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      continuation: { snapshotId: beforeCancel.snapshotId, asOf: beforeCancel.asOf }
    });
    expect(bound.items.map((item) => item.id)).toEqual([created.id]);
    expect(bound.totals.total.minorUnits).toBe("100");
    const fresh = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17"
    });
    expect(fresh.items).toEqual([]);
    expect(fresh.totals.total.minorUnits).toBe("0");
  });

  it("fails explicitly when an exact aggregate cannot fit the frozen money bound", async () => {
    const target = await fixture("totals-overflow");
    await createSafeDrop(pool, createInput(target, {
      amount: { currency: "USD", minorUnits: "9223372036854775807" }
    }));
    await createSafeDrop(pool, createInput(target, {
      category: "Reg Safe",
      amount: { currency: "USD", minorUnits: "1" },
      pncMachineId: null
    }));
    await assertRejectedCode(listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17"
    }), "22003");
  });
});

describe("MG-04 Operations Foundation authority", () => {
  it("allows current published-shift employee creation and bounded manager scope", async () => {
    const target = await fixture("assignment-and-manager", "UTC");
    const scheduled = await employee(target, "mg04-scheduled-employee");
    const scopedManager = await manager(target, "mg04-scoped-manager");
    if (scheduled.employeeLocationId === undefined) throw new Error("Employee location missing.");
    await grant(target, scheduled.membershipId, "operations", ["create"]);
    await grant(target, scheduled.membershipId, "schedules", ["create"]);
    await grant(target, scopedManager.membershipId, "operations", ["create"]);

    const now = Math.floor(Date.now() / 1000) * 1000;
    const start = new Date(now - 10 * 60_000);
    const end = new Date(now + 10 * 60_000);
    const localDate = start.toISOString().slice(0, 10);
    const draft = await createScheduleVersion(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      label: "Synthetic MG-04 live assignment",
      idempotencyKey: randomUUID()
    });
    const published = await publishScheduleVersion(pool, {
      sessionId: target.owner.sessionId,
      scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [{
        employeeLocationId: scheduled.employeeLocationId,
        localDate,
        localStartAt: start.toISOString().slice(0, 19),
        localEndAt: end.toISOString().slice(0, 19),
        resolvedStartAt: start.toISOString(),
        resolvedEndAt: end.toISOString(),
        startUtcOffsetSeconds: 0,
        endUtcOffsetSeconds: 0,
        responsibilities: ["operations"],
        overlapApproved: false
      }],
      idempotencyKey: randomUUID()
    });
    const assignmentId = published.assignmentIds[0];
    if (assignmentId === undefined) throw new Error("Published assignment missing.");
    const employeeRecord = await createSafeDrop(pool, createInput(target, {
      sessionId: scheduled.sessionId,
      occurredAt: "2020-01-02T12:00:00Z",
      category: "Reg Safe",
      pncMachineId: null,
      shiftAssignmentId: assignmentId
    }));
    const managerRecord = await createSafeDrop(pool, createInput(target, {
      sessionId: scopedManager.sessionId,
      category: "Liquid Cash",
      pncMachineId: null
    }));
    const authorities = await queueQuery<{
      operation_record_id: string;
      work_authority_kind: string;
      asserted_shift_assignment_id: string | null;
    }>(
      `SELECT operation_record_id,work_authority_kind,asserted_shift_assignment_id
         FROM bm.operation_record_revisions
        WHERE tenant_id=$1 AND operation_record_id=ANY($2::uuid[])
        ORDER BY operation_record_id`,
      [target.tenantId, [employeeRecord.id, managerRecord.id]]
    );
    expect(authorities.rows).toEqual(expect.arrayContaining([
      {
        operation_record_id: employeeRecord.id,
        work_authority_kind: "published_assignment",
        asserted_shift_assignment_id: assignmentId
      },
      {
        operation_record_id: managerRecord.id,
        work_authority_kind: "operations_permission",
        asserted_shift_assignment_id: null
      }
    ]));
  });

  it("requires current employee work coverage and records temporary coverage instead of inventing a shift", async () => {
    const target = await fixture("employee-coverage");
    const covered = await employee(target, "mg04-covered-employee");
    const uncovered = await employee(target, "mg04-uncovered-employee");
    await grant(target, covered.membershipId, "operations", ["view", "create"]);
    await grant(target, covered.membershipId, "schedules", ["view", "create"]);
    await grant(target, uncovered.membershipId, "operations", ["create"]);
    await grant(target, uncovered.membershipId, "schedules", ["create"]);
    const coverage = await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      subjectMembershipId: covered.membershipId,
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      actions: ["view", "create"],
      fields: ["operations.*"],
      reason: "Synthetic live work coverage",
      idempotencyKey: randomUUID()
    });

    const created = await createSafeDrop(pool, createInput(target, {
      sessionId: covered.sessionId,
      occurredAt: "2020-01-02T12:00:00-05:00",
      category: "Reg Safe",
      pncMachineId: null
    }));
    const authority = await queueQuery<{
      work_authority_kind: string;
      work_authority_id: string;
      employee_location_assignment_id: string;
      asserted_shift_assignment_id: string | null;
    }>(
      `SELECT work_authority_kind,work_authority_id,employee_location_assignment_id,
              asserted_shift_assignment_id
         FROM bm.operation_record_revisions
        WHERE tenant_id=$1 AND operation_record_id=$2`,
      [target.tenantId, created.id]
    );
    expect(authority.rows[0]).toEqual({
      work_authority_kind: "temporary_coverage",
      work_authority_id: coverage.temporaryCoverageGrantId,
      employee_location_assignment_id: covered.employeeLocationId,
      asserted_shift_assignment_id: null
    });
    await assertRejectedCode(createSafeDrop(pool, createInput(target, {
      sessionId: covered.sessionId,
      category: "Reg Safe",
      pncMachineId: null,
      shiftAssignmentId: randomUUID()
    })), "BM422");
    await assertRejectedCode(createSafeDrop(pool, createInput(target, {
      sessionId: uncovered.sessionId,
      category: "Reg Safe",
      pncMachineId: null
    })), "42501");
  });

  it("enforces READ_ONLY support and preserves support-user origin plus actual actor for FULL", async () => {
    const target = await fixture("support-modes");
    const ownerRecord = await createSafeDrop(pool, createInput(target, {
      category: "Reg Safe", pncMachineId: null
    }));
    const readOnly = await supportGrant(target, "READ_ONLY", ["view"]);
    await expect(getSafeDrop(pool, {
      sessionId: readOnly.sessionId,
      supportGrantId: readOnly.grantId,
      locationId: target.locationId,
      recordId: ownerRecord.id
    })).resolves.toMatchObject({ id: ownerRecord.id });
    await assertRejectedCode(createSafeDrop(pool, createInput(target, {
      sessionId: readOnly.sessionId,
      supportGrantId: readOnly.grantId,
      category: "Reg Safe",
      pncMachineId: null
    })), "42501");

    const full = await supportGrant(target, "FULL", ["view", "create"]);
    const supportRecord = await createSafeDrop(pool, createInput(target, {
      sessionId: full.sessionId,
      supportGrantId: full.grantId,
      category: "Liquid Cash",
      pncMachineId: null
    }));
    expect(supportRecord.originalAuthorId).toBe(full.administratorId);
    const provenance = await queueQuery<{
      original_author_kind: string;
      actor_user_id: string;
      actor_kind: string;
      support_grant_id: string;
      audit_actor: string;
      audit_kind: string;
    }>(
      `SELECT record.original_author_kind,revision.actor_user_id,revision.actor_kind,
              revision.support_grant_id,audit.actor_id AS audit_actor,audit.actor_kind AS audit_kind
         FROM bm.operation_records AS record
         JOIN bm.operation_record_revisions AS revision
           ON revision.tenant_id=record.tenant_id AND revision.id=record.current_revision_id
         JOIN bm.audit_events AS audit
           ON audit.tenant_id=record.tenant_id AND audit.record_id=record.id
        WHERE record.tenant_id=$1 AND record.id=$2`,
      [target.tenantId, supportRecord.id]
    );
    expect(provenance.rows[0]).toEqual({
      original_author_kind: "support_user",
      actor_user_id: full.administratorId,
      actor_kind: "support",
      support_grant_id: full.grantId,
      audit_actor: full.administratorId,
      audit_kind: "support"
    });

    await revokeSupportGrant(pool, {
      sessionId: target.owner.sessionId,
      grantId: full.grantId,
      expectedVersion: full.grantVersion,
      notes: "Synthetic MG-04 revocation",
      idempotencyKey: randomUUID()
    });
    await expect(getSafeDrop(pool, {
      sessionId: full.sessionId,
      supportGrantId: full.grantId,
      locationId: target.locationId,
      recordId: supportRecord.id
    })).resolves.toBeNull();
    await inspector.query(
      "UPDATE bm_auth.platform_administrators SET status='suspended' WHERE user_id=$1",
      [readOnly.administratorId]
    );
    await expect(getSafeDrop(pool, {
      sessionId: readOnly.sessionId,
      supportGrantId: readOnly.grantId,
      locationId: target.locationId,
      recordId: ownerRecord.id
    })).resolves.toBeNull();
    const expiring = await supportGrant(target, "READ_ONLY", ["view"], 500);
    await delay(600);
    await expect(getSafeDrop(pool, {
      sessionId: expiring.sessionId,
      supportGrantId: expiring.grantId,
      locationId: target.locationId,
      recordId: ownerRecord.id
    })).resolves.toBeNull();
  });

  it("does not disclose a foreign tenant record through a valid local session", async () => {
    const source = await fixture("foreign-source");
    const other = await fixture("foreign-reader");
    const record = await createSafeDrop(pool, createInput(source));
    await expect(getSafeDrop(pool, {
      sessionId: other.owner.sessionId,
      locationId: other.locationId,
      recordId: record.id
    })).resolves.toBeNull();
  });
});

describe("MG-04 Operations Foundation storage security and plans", () => {
  it("forces RLS, denies bm_app table access, and exposes only reviewed entry points", async () => {
    const tables = await inspector.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT relname,relrowsecurity,relforcerowsecurity
         FROM pg_class
        WHERE relnamespace='bm'::regnamespace
          AND relname=ANY($1::text[])
        ORDER BY relname`,
      [["business_days", "economic_events", "operation_records",
        "operation_record_revisions", "operation_revision_evidence", "safe_drop_revisions"]]
    );
    expect(tables.rows).toHaveLength(6);
    expect(tables.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true);
    const directDml = await inspector.query<{ role_name: string; has_dml: boolean }>(
      `SELECT role_scope.role_name,
              bool_or(has_table_privilege(role_scope.role_name,'bm.' || table_scope.table_name,'INSERT') OR
                      has_table_privilege(role_scope.role_name,'bm.' || table_scope.table_name,'UPDATE') OR
                      has_table_privilege(role_scope.role_name,'bm.' || table_scope.table_name,'DELETE')) AS has_dml
         FROM unnest(ARRAY['bm_app','bm_worker','public']) AS role_scope(role_name)
        CROSS JOIN unnest($1::text[]) AS table_scope(table_name)
        GROUP BY role_scope.role_name
        ORDER BY role_scope.role_name`,
      [["business_days", "economic_events", "operation_records",
        "operation_record_revisions", "operation_revision_evidence", "safe_drop_revisions"]]
    );
    expect(directDml.rows).toEqual([
      { role_name: "bm_app", has_dml: false },
      { role_name: "bm_worker", has_dml: false },
      { role_name: "public", has_dml: false }
    ]);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE bm_app");
      await expect(client.query("SELECT * FROM bm.operation_records LIMIT 1"))
        .rejects.toMatchObject({ code: "42501" });
      await client.query("ROLLBACK");
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE bm_app");
      await expect(client.query(
        `INSERT INTO bm.economic_events
           (tenant_id,id,location_id,occurred_at,currency)
         VALUES ($1,$2,$3,statement_timestamp(),'USD')`,
        [randomUUID(), randomUUID(), randomUUID()]
      )).rejects.toMatchObject({ code: "42501" });
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }

    const functions = await inspector.query<{ proname: string; owner: string; search_path: string }>(
      `SELECT procedure.proname,pg_get_userbyid(procedure.proowner) AS owner,
              array_to_string(procedure.proconfig,',') AS search_path
         FROM pg_proc AS procedure
        WHERE procedure.pronamespace='bm'::regnamespace
          AND procedure.proname=ANY($1::text[])
        ORDER BY procedure.proname`,
      [["create_safe_drop", "get_safe_drop", "list_safe_drops"]]
    );
    expect(functions.rows).toHaveLength(3);
    expect(functions.rows.every((row) => row.owner === "bm_queue_executor" &&
      row.search_path === "search_path=pg_catalog")).toBe(true);
  });

  it("rejects provenance, first-save, revision, and hard-delete mutation", async () => {
    const target = await fixture("immutability");
    const record = await createSafeDrop(pool, createInput(target));
    await assertRejectedCode(queueQuery(
      "UPDATE bm.operation_records SET original_author_id=$3 WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, record.id, randomUUID()]
    ), "55000");
    await assertRejectedCode(queueQuery(
      "UPDATE bm.operation_records SET first_saved_at=first_saved_at+interval '1 second' WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, record.id]
    ), "55000");
    await assertRejectedCode(queueQuery(
      "UPDATE bm.operation_record_revisions SET notes='overwrite' WHERE tenant_id=$1 AND operation_record_id=$2",
      [target.tenantId, record.id]
    ), "42501");
    await assertRejectedCode(queueQuery(
      "DELETE FROM bm.operation_records WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, record.id]
    ), "42501");
  });

  it("uses the current-head and future PNC interval indexes for their intended shapes", async () => {
    const target = await fixture("query-plans");
    const machineB = randomUUID();
    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      `INSERT INTO bm.pnc_machines
         (tenant_id,id,location_id,label,active_from)
       VALUES ($1,$2,$3,'Synthetic machine B','2020-01-01T00:00:00Z')`,
      [target.tenantId, machineB, target.locationId]
    ));
    const created = await createSafeDrop(pool, createInput(target, {
      occurredAt: "2026-09-17T10:00:00-04:00",
      amount: { currency: "USD", minorUnits: "10" }
    }));
    const cancelledA = await createSafeDrop(pool, createInput(target, {
      occurredAt: "2026-09-17T10:30:00-04:00",
      amount: { currency: "USD", minorUnits: "11" }
    }));
    await cancelAsFixture(target, cancelledA.id);
    await createSafeDrop(pool, createInput(target, {
      occurredAt: "2026-09-17T10:15:00-04:00",
      amount: { currency: "USD", minorUnits: "20" },
      pncMachineId: machineB
    }));
    await createSafeDrop(pool, createInput(target, {
      occurredAt: "2026-09-17T10:20:00-04:00",
      category: "Reg Safe",
      amount: { currency: "USD", minorUnits: "30" },
      pncMachineId: null
    }));
    await createSafeDrop(pool, createInput(target, {
      occurredAt: "2026-09-17T10:25:00-04:00",
      category: "Liquid Cash",
      amount: { currency: "USD", minorUnits: "40" },
      pncMachineId: null
    }));
    const totals = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17"
    });
    expect(totals.totals).toMatchObject({
      pncSafe: { minorUnits: "30" },
      regSafe: { minorUnits: "30" },
      liquidCash: { minorUnits: "40" },
      total: { minorUnits: "100" }
    });
    const businessDayId = (await queueQuery<{ business_day_id: string }>(
      `SELECT business_day_id FROM bm.operation_record_revisions
        WHERE tenant_id=$1 AND operation_record_id=$2`,
      [target.tenantId, created.id]
    )).rows[0]?.business_day_id;
    if (businessDayId === undefined) throw new Error("Business day fixture missing.");
    const client = await inspector.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE bm_queue_executor");
      await client.query("SET LOCAL enable_seqscan=off");
      await client.query("SET LOCAL enable_sort=off");
      const lookupPlan = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN (COSTS OFF)
         SELECT current_revision_id FROM bm.operation_records
          WHERE tenant_id=$1 AND location_id=$2 AND id=$3`,
        [target.tenantId, target.locationId, created.id]
      );
      const currentPlan = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN (COSTS OFF)
         SELECT DISTINCT ON (operation_record_id) operation_record_id,id,version,state
           FROM bm.operation_record_revisions
          WHERE tenant_id=$1 AND location_id=$2 AND business_day_id=$3
            AND saved_at <= statement_timestamp()
          ORDER BY operation_record_id,version DESC,id DESC`,
        [target.tenantId, target.locationId, businessDayId]
      );
      const pncRows = await client.query<{ operation_record_id: string }>(
        `SELECT safe_drop.operation_record_id
           FROM bm.safe_drop_revisions AS safe_drop
           JOIN bm.operation_records AS record
             ON record.tenant_id=safe_drop.tenant_id
            AND record.id=safe_drop.operation_record_id
            AND record.current_revision_id=safe_drop.operation_revision_id
            AND record.current_state='active'
          WHERE safe_drop.tenant_id=$1 AND safe_drop.location_id=$2
            AND safe_drop.pnc_machine_id=$3 AND safe_drop.category='PNC Safe'
            AND safe_drop.occurred_at >= $4::timestamptz
            AND safe_drop.occurred_at < $5::timestamptz
          ORDER BY safe_drop.occurred_at,safe_drop.operation_record_id`,
        [target.tenantId, target.locationId, target.machineId,
          "2026-09-17T14:00:00Z", "2026-09-17T15:00:00Z"]
      );
      const pncPlan = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN (COSTS OFF)
         SELECT safe_drop.operation_record_id
           FROM bm.safe_drop_revisions AS safe_drop
           JOIN bm.operation_records AS record
             ON record.tenant_id=safe_drop.tenant_id
            AND record.id=safe_drop.operation_record_id
            AND record.current_revision_id=safe_drop.operation_revision_id
            AND record.current_state='active'
          WHERE safe_drop.tenant_id=$1 AND safe_drop.location_id=$2
            AND safe_drop.pnc_machine_id=$3 AND safe_drop.category='PNC Safe'
            AND safe_drop.occurred_at >= $4::timestamptz
            AND safe_drop.occurred_at < $5::timestamptz
          ORDER BY safe_drop.occurred_at,safe_drop.operation_record_id`,
        [target.tenantId, target.locationId, target.machineId,
          "2026-09-17T14:00:00Z", "2026-09-17T15:00:00Z"]
      );
      expect(pncRows.rows).toEqual([{ operation_record_id: created.id }]);
      expect(lookupPlan.rows.map((row) => row["QUERY PLAN"]).join("\n"))
        .toMatch(/Index (?:Only )?Scan using operation_records_/u);
      expect(currentPlan.rows.map((row) => row["QUERY PLAN"]).join("\n"))
        .toContain("operation_revisions_day_snapshot_idx");
      expect(pncPlan.rows.map((row) => row["QUERY PLAN"]).join("\n"))
        .toContain("safe_drop_pnc_window_idx");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });
});
