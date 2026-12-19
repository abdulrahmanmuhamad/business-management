import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import Ajv2020 from "../../packages/contracts/node_modules/ajv/dist/2020.js";
import addFormats from "../../packages/contracts/node_modules/ajv-formats/dist/index.js";
import type { QueryResult } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
  revokeTemporaryCoverageGrantForSubject,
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
const currentPool = createDatabasePool(testDatabaseUrl);
let pool=currentPool;
const currentInspector = createDatabasePool(testMigrationDatabaseUrl);
let inspector=currentInspector;
import {migrationFixture} from '../support/settings-migration-fixture.js';
beforeEach(async context=>{
 pool=currentPool;inspector=currentInspector;
 if(/creates one immutable PNC record|rejects a raw EUR subtype/.test(context.task.name)){
  // Preserve original historical currency assertions on the protected parent.
  const legacy=await migrationFixture('079_bm025_supported_currency_precision.sql');
  expect(legacy.run().status).toBe(0);pool=legacy.runtime;inspector=legacy.owner;
 }
});
const eventSchemaPath = resolve(process.cwd(), "docs/m0/contracts/schemas.json");
const eventSchema = JSON.parse(readFileSync(eventSchemaPath, "utf8")) as object;
const eventSchemaUri = pathToFileURL(eventSchemaPath).href;
const eventAjv = new Ajv2020({
  allErrors: true,
  strict: true,
  strictRequired: false,
  strictTypes: false
});
addFormats(eventAjv);
eventAjv.addSchema(eventSchema, eventSchemaUri);
const validateOperationChangedEvent = eventAjv.compile({
  $ref: `${eventSchemaUri}#/$defs/Event1`
});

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

async function insertSuccessorRevision(
  target: Fixture,
  recordId: string,
  version: number,
  predecessorRevisionId: string,
  state: "active" | "cancelled" = "active",
  locationId = target.locationId
): Promise<string> {
  const revisionId = randomUUID();
  await queueQuery(
    `INSERT INTO bm.operation_record_revisions
       (tenant_id,id,location_id,operation_record_id,version,predecessor_revision_id,
        actor_user_id,actor_kind,support_grant_id,saved_at,state,change,business_day_id,
        occurred_at,source_utc_offset_minutes,employee_location_assignment_id,
        permission_grant_id,permission_grant_version,work_authority_kind,
        work_authority_id,work_authority_version,asserted_shift_assignment_id,command_id,notes)
     SELECT revision.tenant_id,$3,$6,revision.operation_record_id,$4,$5,
            revision.actor_user_id,revision.actor_kind,revision.support_grant_id,
            statement_timestamp(),$7,
            CASE WHEN $7='cancelled' THEN 'cancelled' ELSE 'corrected' END,
            revision.business_day_id,revision.occurred_at,revision.source_utc_offset_minutes,
            revision.employee_location_assignment_id,revision.permission_grant_id,
            revision.permission_grant_version,revision.work_authority_kind,
            revision.work_authority_id,revision.work_authority_version,
            revision.asserted_shift_assignment_id,gen_random_uuid(),revision.notes
       FROM bm.operation_record_revisions AS revision
      WHERE revision.tenant_id=$1 AND revision.operation_record_id=$2 AND revision.version=1`,
    [target.tenantId, recordId, revisionId, version, predecessorRevisionId, locationId, state]
  );
  return revisionId;
}

async function insertMatchingSafeDropSubtype(
  target: Fixture,
  recordId: string,
  revisionId: string
): Promise<void> {
  await queueQuery(
    `INSERT INTO bm.safe_drop_revisions
       (tenant_id,operation_revision_id,operation_record_id,location_id,business_day_id,
        category,amount_minor_units,currency,occurred_at,pnc_machine_id,pnc_machine_version,
        pnc_machine_label_snapshot,pnc_machine_external_reference_snapshot,
        pnc_machine_active_from_snapshot,pnc_machine_active_until_snapshot)
     SELECT safe_drop.tenant_id,$3,safe_drop.operation_record_id,safe_drop.location_id,
            revision.business_day_id,safe_drop.category,safe_drop.amount_minor_units,
            safe_drop.currency,revision.occurred_at,safe_drop.pnc_machine_id,
            safe_drop.pnc_machine_version,safe_drop.pnc_machine_label_snapshot,
            safe_drop.pnc_machine_external_reference_snapshot,
            safe_drop.pnc_machine_active_from_snapshot,
            safe_drop.pnc_machine_active_until_snapshot
       FROM bm.safe_drop_revisions AS safe_drop
       JOIN bm.operation_record_revisions AS revision
         ON revision.tenant_id=safe_drop.tenant_id
        AND revision.id=$3
      WHERE safe_drop.tenant_id=$1
        AND safe_drop.operation_record_id=$2
        AND safe_drop.operation_revision_id=(
          SELECT current_revision_id FROM bm.operation_records
           WHERE tenant_id=$1 AND id=$2
        )`,
    [target.tenantId, recordId, revisionId]
  );
}

async function advanceWithSubtypeOverrides(
  target: Fixture,
  recordId: string,
  overrides: {
    readonly operationRecordId?: string;
    readonly locationId?: string;
    readonly businessDayId?: string;
    readonly occurredAt?: string;
  } = {}
): Promise<string> {
  const revisionId = randomUUID();
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query(
      `INSERT INTO bm.operation_record_revisions
         (tenant_id,id,location_id,operation_record_id,version,predecessor_revision_id,
          actor_user_id,actor_kind,support_grant_id,saved_at,state,change,business_day_id,
          occurred_at,source_utc_offset_minutes,employee_location_assignment_id,
          permission_grant_id,permission_grant_version,work_authority_kind,
          work_authority_id,work_authority_version,asserted_shift_assignment_id,command_id,notes)
       SELECT revision.tenant_id,$3,revision.location_id,revision.operation_record_id,
              revision.version+1,revision.id,revision.actor_user_id,revision.actor_kind,
              revision.support_grant_id,statement_timestamp(),'active','corrected',
              revision.business_day_id,revision.occurred_at,revision.source_utc_offset_minutes,
              revision.employee_location_assignment_id,revision.permission_grant_id,
              revision.permission_grant_version,revision.work_authority_kind,
              revision.work_authority_id,revision.work_authority_version,
              revision.asserted_shift_assignment_id,gen_random_uuid(),revision.notes
         FROM bm.operation_records AS record
         JOIN bm.operation_record_revisions AS revision
           ON revision.tenant_id=record.tenant_id
          AND revision.id=record.current_revision_id
        WHERE record.tenant_id=$1 AND record.id=$2`,
      [target.tenantId, recordId, revisionId]
    );
    const generic = (await client.query<{
      location_id: string;
      business_day_id: string;
      occurred_at: string;
    }>(
      `SELECT location_id,business_day_id,occurred_at
         FROM bm.operation_record_revisions
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, revisionId]
    )).rows[0];
    if (generic === undefined) throw new Error("Successor revision fixture missing.");
    await client.query(
      `INSERT INTO bm.safe_drop_revisions
         (tenant_id,operation_revision_id,operation_record_id,location_id,business_day_id,
          category,amount_minor_units,currency,occurred_at,pnc_machine_id,pnc_machine_version,
          pnc_machine_label_snapshot,pnc_machine_external_reference_snapshot,
          pnc_machine_active_from_snapshot,pnc_machine_active_until_snapshot)
       VALUES ($1,$2,$3,$4,$5,'Reg Safe',200,'USD',$6,NULL,NULL,NULL,NULL,NULL,NULL)`,
      [target.tenantId, revisionId, overrides.operationRecordId ?? recordId,
        overrides.locationId ?? generic.location_id,
        overrides.businessDayId ?? generic.business_day_id,
        overrides.occurredAt ?? generic.occurred_at]
    );
    await client.query(
      `UPDATE bm.operation_records
          SET current_revision_id=$3,current_version=current_version+1,
              current_state='active',updated_at=statement_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, recordId, revisionId]
    );
    await client.query("COMMIT");
    return revisionId;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function insertRevisionWithBusinessDay(
  target: Fixture,
  recordId: string,
  businessDayId: string,
  occurredAt: string
): Promise<void> {
  await queueQuery(
    `INSERT INTO bm.operation_record_revisions
       (tenant_id,id,location_id,operation_record_id,version,predecessor_revision_id,
        actor_user_id,actor_kind,support_grant_id,saved_at,state,change,business_day_id,
        occurred_at,source_utc_offset_minutes,employee_location_assignment_id,
        permission_grant_id,permission_grant_version,work_authority_kind,
        work_authority_id,work_authority_version,asserted_shift_assignment_id,command_id,notes)
     SELECT revision.tenant_id,gen_random_uuid(),revision.location_id,
            revision.operation_record_id,revision.version+1,revision.id,
            revision.actor_user_id,revision.actor_kind,revision.support_grant_id,
            statement_timestamp(),'active','corrected',$3,$4::timestamptz,
            revision.source_utc_offset_minutes,revision.employee_location_assignment_id,
            revision.permission_grant_id,revision.permission_grant_version,
            revision.work_authority_kind,revision.work_authority_id,
            revision.work_authority_version,revision.asserted_shift_assignment_id,
            gen_random_uuid(),revision.notes
       FROM bm.operation_records AS record
       JOIN bm.operation_record_revisions AS revision
         ON revision.tenant_id=record.tenant_id
        AND revision.id=record.current_revision_id
      WHERE record.tenant_id=$1 AND record.id=$2`,
    [target.tenantId, recordId, businessDayId, occurredAt]
  );
}

async function advanceSafeDropRevision(
  target: Fixture,
  recordId: string,
  input: {
    readonly businessDate: string;
    readonly occurredAt: string;
    readonly state?: "active" | "cancelled";
    readonly category: "PNC Safe" | "Reg Safe" | "Liquid Cash";
    readonly minorUnits: string;
  }
): Promise<string> {
  const revisionId = randomUUID();
  const state = input.state ?? "active";
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query("SET CONSTRAINTS ALL DEFERRED");
    const day = await client.query<{ id: string }>(
      `SELECT id FROM bm.operations_business_day_for_date($1,$2,$3::date,true)`,
      [target.tenantId, target.locationId, input.businessDate]
    );
    const businessDayId = day.rows[0]?.id;
    if (businessDayId === undefined) throw new Error("Correction business day fixture missing.");
    await client.query(
      `INSERT INTO bm.operation_record_revisions
         (tenant_id,id,location_id,operation_record_id,version,predecessor_revision_id,
          actor_user_id,actor_kind,support_grant_id,saved_at,state,change,business_day_id,
          occurred_at,source_utc_offset_minutes,employee_location_assignment_id,
          permission_grant_id,permission_grant_version,work_authority_kind,
          work_authority_id,work_authority_version,asserted_shift_assignment_id,command_id,notes)
       SELECT revision.tenant_id,$3,revision.location_id,revision.operation_record_id,
              revision.version+1,revision.id,revision.actor_user_id,revision.actor_kind,
              revision.support_grant_id,statement_timestamp(),$4,
              CASE WHEN $4='cancelled' THEN 'cancelled' ELSE 'corrected' END,
              $5,$6::timestamptz,revision.source_utc_offset_minutes,
              revision.employee_location_assignment_id,revision.permission_grant_id,
              revision.permission_grant_version,revision.work_authority_kind,
              revision.work_authority_id,revision.work_authority_version,
              revision.asserted_shift_assignment_id,gen_random_uuid(),revision.notes
         FROM bm.operation_records AS record
         JOIN bm.operation_record_revisions AS revision
           ON revision.tenant_id=record.tenant_id
          AND revision.id=record.current_revision_id
        WHERE record.tenant_id=$1 AND record.id=$2`,
      [target.tenantId, recordId, revisionId, state, businessDayId, input.occurredAt]
    );
    await client.query(
      `INSERT INTO bm.safe_drop_revisions
         (tenant_id,operation_revision_id,operation_record_id,location_id,business_day_id,
          category,amount_minor_units,currency,occurred_at,pnc_machine_id,pnc_machine_version,
          pnc_machine_label_snapshot,pnc_machine_external_reference_snapshot,
          pnc_machine_active_from_snapshot,pnc_machine_active_until_snapshot)
       SELECT $1,$3,$2,$4,$5,$6,$7::bigint,'USD',$8::timestamptz,
              CASE WHEN $6='PNC Safe' THEN machine.id END,
              CASE WHEN $6='PNC Safe' THEN machine.version END,
              CASE WHEN $6='PNC Safe' THEN machine.label END,
              CASE WHEN $6='PNC Safe' THEN machine.external_reference END,
              CASE WHEN $6='PNC Safe' THEN machine.active_from END,
              CASE WHEN $6='PNC Safe' THEN machine.active_until END
         FROM bm.pnc_machines AS machine
        WHERE machine.tenant_id=$1 AND machine.location_id=$4 AND machine.id=$9`,
      [target.tenantId, recordId, revisionId, target.locationId, businessDayId,
        input.category, input.minorUnits, input.occurredAt, target.machineId]
    );
    await client.query(
      `UPDATE bm.operation_records
          SET current_revision_id=$3,current_version=current_version+1,current_state=$4,
              updated_at=statement_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, recordId, revisionId, state]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return revisionId;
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

async function concurrentQueueQueries<T extends Record<string, unknown>>(
  statement: string,
  parameterSets: readonly (readonly unknown[])[]
): Promise<readonly QueryResult<T>[]> {
  const clients = await Promise.all(parameterSets.map(() => inspector.connect()));
  try {
    await Promise.all(clients.map(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE bm_queue_executor");
    }));
    const results = await Promise.all(clients.map(async (client, index) => {
      const result = await client.query<T>(statement, [...(parameterSets[index] ?? [])]);
      await client.query("COMMIT");
      return result;
    }));
    return results;
  } catch (error) {
    await Promise.all(clients.map((client) => client.query("ROLLBACK").catch(() => undefined)));
    throw error;
  } finally {
    for (const client of clients) client.release();
  }
}

interface MachineSnapshot {
  readonly id: string;
  readonly version: number;
  readonly label: string;
  readonly externalReference: string | null;
  readonly activeFrom: string;
  readonly activeUntil: string | null;
}

interface RawSubtypeValues {
  readonly category: "PNC Safe" | "Reg Safe" | "Liquid Cash";
  readonly currency: string;
  readonly occurredAt: string;
  readonly pncMachineId: string | null;
  readonly pncMachineVersion: number | null;
  readonly pncMachineLabel: string | null;
  readonly pncMachineExternalReference: string | null;
  readonly pncMachineActiveFrom: string | null;
  readonly pncMachineActiveUntil: string | null;
}

interface RawRollbackWitnesses {
  readonly revisionId: string;
  readonly economicEventId: string;
  readonly auditId: string;
  readonly outboxId: string;
  readonly idempotencyKey: string;
}

async function readMachineSnapshot(
  target: Fixture,
  machineId = target.machineId
): Promise<MachineSnapshot> {
  const result = await queueQuery<{
    id: string;
    version: number;
    label: string;
    external_reference: string | null;
    active_from: string;
    active_until: string | null;
  }>(
    `SELECT id,version,label,external_reference,
            active_from::text,active_until::text
       FROM bm.pnc_machines
      WHERE tenant_id=$1 AND location_id=$2 AND id=$3`,
    [target.tenantId, target.locationId, machineId]
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("PNC machine snapshot fixture missing.");
  return {
    id: row.id,
    version: row.version,
    label: row.label,
    externalReference: row.external_reference,
    activeFrom: row.active_from,
    activeUntil: row.active_until
  };
}

function rawPncSubtype(
  machine: MachineSnapshot,
  occurredAt = "2026-09-17T12:00:00-04:00",
  overrides: Partial<RawSubtypeValues> = {}
): RawSubtypeValues {
  return {
    category: "PNC Safe",
    currency: "USD",
    occurredAt,
    pncMachineId: machine.id,
    pncMachineVersion: machine.version,
    pncMachineLabel: machine.label,
    pncMachineExternalReference: machine.externalReference,
    pncMachineActiveFrom: machine.activeFrom,
    pncMachineActiveUntil: machine.activeUntil,
    ...overrides
  };
}

function rawNonPncSubtype(
  category: "Reg Safe" | "Liquid Cash",
  overrides: Partial<RawSubtypeValues> = {}
): RawSubtypeValues {
  return {
    category,
    currency: "USD",
    occurredAt: "2026-09-17T12:00:00-04:00",
    pncMachineId: null,
    pncMachineVersion: null,
    pncMachineLabel: null,
    pncMachineExternalReference: null,
    pncMachineActiveFrom: null,
    pncMachineActiveUntil: null,
    ...overrides
  };
}

async function commitRawSuccessor(
  target: Fixture,
  recordId: string,
  subtype: RawSubtypeValues,
  witnesses?: RawRollbackWitnesses,
  amountMinorUnits = 200
): Promise<string> {
  const revisionId = witnesses?.revisionId ?? randomUUID();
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
       SELECT revision.tenant_id,$3,revision.location_id,revision.operation_record_id,
              revision.version+1,revision.id,revision.actor_user_id,revision.actor_kind,
              revision.support_grant_id,statement_timestamp(),'active','corrected',
              revision.business_day_id,$4::timestamptz,revision.source_utc_offset_minutes,
              revision.employee_location_assignment_id,revision.permission_grant_id,
              revision.permission_grant_version,revision.work_authority_kind,
              revision.work_authority_id,revision.work_authority_version,
              revision.asserted_shift_assignment_id,gen_random_uuid(),revision.notes
         FROM bm.operation_records AS record
         JOIN bm.operation_record_revisions AS revision
           ON revision.tenant_id=record.tenant_id
          AND revision.id=record.current_revision_id
        WHERE record.tenant_id=$1 AND record.id=$2`,
      [target.tenantId, recordId, revisionId, subtype.occurredAt]
    );
    await client.query(
      `INSERT INTO bm.safe_drop_revisions
         (tenant_id,operation_revision_id,operation_record_id,location_id,business_day_id,
          category,amount_minor_units,currency,occurred_at,pnc_machine_id,pnc_machine_version,
          pnc_machine_label_snapshot,pnc_machine_external_reference_snapshot,
          pnc_machine_active_from_snapshot,pnc_machine_active_until_snapshot)
       SELECT revision.tenant_id,revision.id,revision.operation_record_id,revision.location_id,
              revision.business_day_id,$4,$12,$5,revision.occurred_at,$6,$7,$8,$9,$10,$11
         FROM bm.operation_record_revisions AS revision
        WHERE revision.tenant_id=$1 AND revision.operation_record_id=$2 AND revision.id=$3`,
      [target.tenantId, recordId, revisionId, subtype.category, subtype.currency,
        subtype.pncMachineId, subtype.pncMachineVersion, subtype.pncMachineLabel,
        subtype.pncMachineExternalReference, subtype.pncMachineActiveFrom,
        subtype.pncMachineActiveUntil, amountMinorUnits]
    );
    await client.query(
      `UPDATE bm.operation_records
          SET current_revision_id=$3,current_version=current_version+1,
              current_state='active',updated_at=statement_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, recordId, revisionId]
    );
    if (witnesses !== undefined) {
      await client.query(
        `INSERT INTO bm.economic_events
           (tenant_id,id,location_id,occurred_at,currency)
         VALUES ($1,$2,$3,$4::timestamptz,'USD')`,
        [target.tenantId, witnesses.economicEventId, target.locationId, subtype.occurredAt]
      );
      await client.query(
        `INSERT INTO bm.audit_events
           (tenant_id,id,location_id,actor_id,actor_kind,action,record_type,
            record_id,record_version,details)
         SELECT $1,$3,record.location_id,$4,'user','operations.safe_drop.corrected',
                'safe_drop',record.id,record.current_version,'{}'::jsonb
           FROM bm.operation_records AS record
          WHERE record.tenant_id=$1 AND record.id=$2`,
        [target.tenantId, recordId, witnesses.auditId, target.owner.userId]
      );
      await client.query(
        `INSERT INTO bm.outbox_events
           (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,
            event_type,schema_version,actor,causation_id,payload)
         SELECT $1,$3,record.location_id,'safe_drop',record.id,record.current_version,
                'operation.changed.v1',1,
                jsonb_build_object('id',$4::uuid,'kind','user','support_grant_id',NULL),
                gen_random_uuid(),jsonb_build_object('change','corrected')
           FROM bm.operation_records AS record
          WHERE record.tenant_id=$1 AND record.id=$2`,
        [target.tenantId, recordId, witnesses.outboxId, target.owner.userId]
      );
      await client.query(
        `INSERT INTO bm.idempotency_records
           (tenant_id,actor_id,operation,idempotency_key,request_hash,status,response,completed_at)
         VALUES ($1,$2,'operations.safe_drop.correct',$3,$4,'completed','{}',statement_timestamp())`,
        [target.tenantId, target.owner.userId, witnesses.idempotencyKey, "a".repeat(64)]
      );
    }
    await client.query("COMMIT");
    return revisionId;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function seedRepresentativePlanRows(target: Fixture, templateRecordId: string): Promise<void> {
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query(
      `INSERT INTO bm.business_days
         (tenant_id,id,location_id,business_date,starts_at,ends_at,timezone_snapshot,
          business_day_cutoff_snapshot,currency_snapshot,currency_precision_snapshot,
          location_configuration_version)
       SELECT $1,gen_random_uuid(),$2,calendar_date,
              bm.operations_resolve_local(calendar_date,location.business_day_cutoff,location.timezone),
              bm.operations_resolve_local(calendar_date+1,location.business_day_cutoff,location.timezone),
              location.timezone,location.business_day_cutoff,location.currency,
              location.currency_precision,location.version
         FROM bm.locations AS location
         CROSS JOIN generate_series('2026-07-20'::date,'2026-09-30'::date,interval '1 day')
           AS generated(value)
         CROSS JOIN LATERAL (SELECT generated.value::date AS calendar_date) AS date_value
        WHERE location.tenant_id=$1 AND location.id=$2
          AND calendar_date <> '2026-09-17'::date
       ON CONFLICT ON CONSTRAINT business_days_tenant_id_location_id_business_date_key DO NOTHING`,
      [target.tenantId, target.locationId]
    );
    await client.query(
      `CREATE TEMP TABLE mg04_plan_seed ON COMMIT DROP AS
       SELECT row_number() OVER(ORDER BY day.id,ordinal) AS seed_ordinal,
              gen_random_uuid() AS record_id,gen_random_uuid() AS revision_id,
              gen_random_uuid() AS economic_event_id,day.id AS business_day_id,
              day.starts_at + ((ordinal % 100) * interval '5 minutes') AS occurred_at,
              CASE ordinal % 3 WHEN 0 THEN 'PNC Safe'
                   WHEN 1 THEN 'Reg Safe' ELSE 'Liquid Cash' END AS category
         FROM bm.business_days AS day
         CROSS JOIN generate_series(1,80) AS item(ordinal)
        WHERE day.tenant_id=$1 AND day.location_id=$2
          AND day.business_date <> '2026-09-17'`,
      [target.tenantId, target.locationId]
    );
    await client.query(
      `INSERT INTO bm.economic_events
         (tenant_id,id,location_id,occurred_at,currency)
       SELECT $1,economic_event_id,$2,occurred_at,'USD' FROM mg04_plan_seed`,
      [target.tenantId, target.locationId]
    );
    await client.query(
      `INSERT INTO bm.operation_records
         (tenant_id,id,location_id,kind,economic_event_id,original_author_kind,
          original_author_id,first_saved_at,source_kind,current_revision_id,current_version,
          current_state,retention_record_type,retention_policy_version,created_at,updated_at)
       SELECT $1,record_id,$2,'safe_drop',economic_event_id,'tenant_membership',$3,
              statement_timestamp(),'manual',revision_id,1,'active','safe_drop',1,
              statement_timestamp(),statement_timestamp()
         FROM mg04_plan_seed`,
      [target.tenantId, target.locationId, target.owner.membershipId]
    );
    await client.query(
      `INSERT INTO bm.operation_record_revisions
         (tenant_id,id,location_id,operation_record_id,version,actor_user_id,actor_kind,
          saved_at,state,change,business_day_id,occurred_at,source_utc_offset_minutes,
          permission_grant_id,permission_grant_version,work_authority_kind,
          work_authority_id,work_authority_version,command_id,notes)
       SELECT $1,seed.revision_id,$2,seed.record_id,1,template.actor_user_id,'user',
              statement_timestamp(),'active','created',seed.business_day_id,seed.occurred_at,0,
              template.permission_grant_id,template.permission_grant_version,
              template.work_authority_kind,template.work_authority_id,
              template.work_authority_version,gen_random_uuid(),''
         FROM mg04_plan_seed AS seed
         CROSS JOIN LATERAL (
           SELECT revision.* FROM bm.operation_record_revisions AS revision
            WHERE revision.tenant_id=$1 AND revision.operation_record_id=$3
            LIMIT 1
         ) AS template`,
      [target.tenantId, target.locationId, templateRecordId]
    );
    const seededRows=Number((await client.query('SELECT count(*) AS n FROM mg04_plan_seed')).rows[0]?.n);
    // Keep the complete representative dataset and transaction. Bound only the
    // subtype insertion statements to the same runtime query budget; no row,
    // constraint, index-plan assertion or financial value is removed.
    for(let start=1;start<=seededRows;start+=500) await client.query(
      `INSERT INTO bm.safe_drop_revisions
         (tenant_id,operation_revision_id,operation_record_id,location_id,business_day_id,
          category,amount_minor_units,currency,occurred_at,pnc_machine_id,pnc_machine_version,
          pnc_machine_label_snapshot,pnc_machine_external_reference_snapshot,
          pnc_machine_active_from_snapshot,pnc_machine_active_until_snapshot)
       SELECT $1,seed.revision_id,seed.record_id,$2,seed.business_day_id,seed.category,1,'USD',
              seed.occurred_at,
              CASE WHEN seed.category='PNC Safe' THEN machine.id END,
              CASE WHEN seed.category='PNC Safe' THEN machine.version END,
              CASE WHEN seed.category='PNC Safe' THEN machine.label END,
              CASE WHEN seed.category='PNC Safe' THEN machine.external_reference END,
              CASE WHEN seed.category='PNC Safe' THEN machine.active_from END,
              CASE WHEN seed.category='PNC Safe' THEN machine.active_until END
         FROM mg04_plan_seed AS seed
         CROSS JOIN bm.pnc_machines AS machine
        WHERE machine.tenant_id=$1 AND machine.location_id=$2 AND machine.id=$3
          AND seed.seed_ordinal BETWEEN $4 AND $5`,
      [target.tenantId, target.locationId, target.machineId,start,start+499]
    );
    expect(Number((await client.query('SELECT count(*) AS n FROM bm.safe_drop_revisions WHERE tenant_id=$1 AND operation_revision_id IN(SELECT revision_id FROM mg04_plan_seed)',[target.tenantId])).rows[0]?.n)).toBe(seededRows);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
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
  await Promise.all([currentPool.end(), currentInspector.end()]);
});

describe("MG-04 Operations Foundation business-day model", () => {
  it("structurally enforces half-open containment for privileged revision inserts", async () => {
    const target = await fixture("structural-containment");
    const exactStart = await createSafeDrop(pool, createInput(target, {
      occurredAt: "2026-09-17T04:00:00-04:00",
      category: "Reg Safe",
      pncMachineId: null
    }));
    const beforeEnd = await createSafeDrop(pool, createInput(target, {
      occurredAt: "2026-09-18T03:59:59.999999-04:00",
      category: "Liquid Cash",
      pncMachineId: null
    }));
    expect(exactStart.businessDate).toBe("2026-09-17");
    expect(beforeEnd.businessDate).toBe("2026-09-17");

    const day = await queueQuery<{ id: string; starts_at: string; ends_at: string }>(
      `SELECT day.id,day.starts_at::text,day.ends_at::text
         FROM bm.business_days AS day
        WHERE day.tenant_id=$1 AND day.location_id=$2 AND day.business_date='2026-09-17'`,
      [target.tenantId, target.locationId]
    );
    const businessDayId = day.rows[0]?.id;
    if (businessDayId === undefined) throw new Error("Structural containment day missing.");

    await assertRejectedCode(insertRevisionWithBusinessDay(
      target, exactStart.id, businessDayId, "2026-09-17T03:59:59.999999-04:00"
    ), "23514");
    await assertRejectedCode(insertRevisionWithBusinessDay(
      target, exactStart.id, businessDayId, "2026-09-18T04:00:00-04:00"
    ), "23514");

    const foreign = await fixture("structural-containment-foreign");
    const foreignRecord = await createSafeDrop(pool, createInput(foreign, {
      category: "Reg Safe", pncMachineId: null
    }));
    const foreignDay = await queueQuery<{ business_day_id: string }>(
      `SELECT business_day_id FROM bm.operation_record_revisions
        WHERE tenant_id=$1 AND operation_record_id=$2 AND version=1`,
      [foreign.tenantId, foreignRecord.id]
    );
    const foreignBusinessDayId = foreignDay.rows[0]?.business_day_id;
    if (foreignBusinessDayId === undefined) throw new Error("Foreign business day missing.");
    await assertRejectedCode(insertRevisionWithBusinessDay(
      target, exactStart.id, foreignBusinessDayId, "2026-09-17T12:00:00-04:00"
    ), "23503");

    const persisted = await getSafeDrop(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      recordId: exactStart.id
    });
    expect(persisted).toMatchObject({ id: exactStart.id, version: 1, businessDate: "2026-09-17" });
  });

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

  it("resolves D-20 spring gaps, fall overlaps, and absolute containment", async () => {
    const spring = await fixture("business-spring-gap", "America/New_York", "02:30:00");
    const fall = await fixture("business-fall-overlap", "America/New_York", "01:30:00");
    const springResult = await queueQuery<{
      resolved_local: string;
      containing_date: string;
      containing_end: string;
    }>(
      `WITH prior AS (
         SELECT * FROM bm.operations_business_day_for_date($1,$2,'2026-03-07',true)
       ), resolved AS (
         SELECT bm.operations_resolve_local('2026-03-08','02:30','America/New_York') AS instant
       ), containing AS (
         SELECT * FROM bm.operations_business_day_for_instant(
           $1,$2,'2026-03-08T07:00:00Z',true
         )
       )
       SELECT to_char(resolved.instant AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS') AS resolved_local,
              containing.business_date::text AS containing_date,
              to_char(containing.ends_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS') AS containing_end
         FROM resolved, containing`,
      [spring.tenantId, spring.locationId]
    );
    expect(springResult.rows[0]).toEqual({
      resolved_local: "2026-03-08 07:30:00",
      containing_date: "2026-03-07",
      containing_end: "2026-03-08 07:30:00"
    });

    const fallResult = await queueQuery<{
      resolved_local: string;
      containing_date: string;
      containing_end: string;
    }>(
      `WITH prior AS (
         SELECT * FROM bm.operations_business_day_for_date($1,$2,'2026-10-31',true)
       ), resolved AS (
         SELECT bm.operations_resolve_local('2026-11-01','01:30','America/New_York') AS instant
       ), containing AS (
         SELECT * FROM bm.operations_business_day_for_instant(
           $1,$2,'2026-11-01T05:45:00Z',true
         )
       )
       SELECT to_char(resolved.instant AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS') AS resolved_local,
              containing.business_date::text AS containing_date,
              to_char(containing.ends_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS') AS containing_end
         FROM resolved, containing`,
      [fall.tenantId, fall.locationId]
    );
    expect(fallResult.rows[0]).toEqual({
      resolved_local: "2026-11-01 06:30:00",
      containing_date: "2026-10-31",
      containing_end: "2026-11-01 06:30:00"
    });
  });

  it("preserves the configured minute across a stable non-one-hour DST gap", async () => {
    const target = await fixture("business-lord-howe", "Australia/Lord_Howe", "02:15:00");
    const resolved = await queueQuery<{ local_value: string; utc_value: string }>(
      `SELECT to_char(instant AT TIME ZONE 'Australia/Lord_Howe','YYYY-MM-DD HH24:MI:SS') AS local_value,
              to_char(instant AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS') AS utc_value
         FROM bm.operations_business_day_for_date($1,$2,'2026-10-04',false) AS day
         CROSS JOIN LATERAL (SELECT day.starts_at AS instant) AS value`,
      [target.tenantId, target.locationId]
    );
    expect(resolved.rows[0]).toEqual({
      local_value: "2026-10-04 02:45:00",
      utc_value: "2026-10-03 15:45:00"
    });
  });

  it("honors containing persisted days and joins the next day to them after a configuration change", async () => {
    const target = await fixture("business-config-change");
    const original = await queueQuery<{
      id: string;
      starts_at: Date;
      ends_at: Date;
      timezone_snapshot: string;
      business_day_cutoff_snapshot: string;
      currency_snapshot: string;
      currency_precision_snapshot: number;
      location_configuration_version: number;
    }>(
      "SELECT * FROM bm.operations_business_day_for_date($1,$2,'2026-09-17',true)",
      [target.tenantId, target.locationId]
    );
    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      `UPDATE bm.locations
          SET business_day_cutoff='22:00',currency='USD',
              currency_precision=2,version=version+1,updated_at=statement_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, target.locationId]
    ));

    const retainedByDate = await queueQuery<{
      id: string;
      timezone_snapshot: string;
      business_day_cutoff_snapshot: string;
      currency_snapshot: string;
      currency_precision_snapshot: number;
      location_configuration_version: number;
    }>(
      `SELECT id,timezone_snapshot,business_day_cutoff_snapshot::text,
              currency_snapshot,currency_precision_snapshot,location_configuration_version
         FROM bm.operations_business_day_for_date($1,$2,'2026-09-17',true)`,
      [target.tenantId, target.locationId]
    );
    expect(retainedByDate.rows[0]).toEqual({
      id: original.rows[0]?.id,
      timezone_snapshot: "America/New_York",
      business_day_cutoff_snapshot: "04:00:00",
      currency_snapshot: "USD",
      currency_precision_snapshot: 2,
      location_configuration_version: 1
    });

    const retained = await queueQuery<{
      id: string;
      timezone_snapshot: string;
      business_day_cutoff_snapshot: string;
      currency_snapshot: string;
      currency_precision_snapshot: number;
      location_configuration_version: number;
    }>(
      `SELECT id,timezone_snapshot,business_day_cutoff_snapshot::text,
              currency_snapshot,currency_precision_snapshot,location_configuration_version
         FROM bm.operations_business_day_for_instant($1,$2,'2026-09-17T20:00:00-04:00',true)`,
      [target.tenantId, target.locationId]
    );
    expect(retained.rows[0]).toEqual({
      id: original.rows[0]?.id,
      timezone_snapshot: "America/New_York",
      business_day_cutoff_snapshot: "04:00:00",
      currency_snapshot: "USD",
      currency_precision_snapshot: 2,
      location_configuration_version: 1
    });

    // 19 Nov 2026: a time after the saved day under the new start belongs to the next day, which starts where the
    // saved day ends (transition day), instead of refusing every entry.
    const transition = await queueQuery<{ business_date: string; starts_at: Date }>(
      `SELECT business_date::text, starts_at FROM bm.operations_business_day_for_instant(
         $1,$2,'2026-09-18T20:00:00-04:00',false
       )`,
      [target.tenantId, target.locationId]
    );
    expect(transition.rows[0]).toEqual({ business_date: "2026-09-18", starts_at: original.rows[0]?.ends_at });
    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      `UPDATE bm.locations
          SET timezone='UTC',version=version+1,updated_at=statement_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, target.locationId]
    ));
    const timezoneRetained = await queueQuery<{ id: string; timezone_snapshot: string }>(
      `SELECT id,timezone_snapshot
         FROM bm.operations_business_day_for_instant(
           $1,$2,'2026-09-17T20:00:00-04:00',true
         )`,
      [target.tenantId, target.locationId]
    );
    expect(timezoneRetained.rows[0]).toEqual({
      id: original.rows[0]?.id,
      timezone_snapshot: "America/New_York"
    });
    const afterTimezone = await queueQuery<{ business_date: string; starts_at: Date }>(
      `SELECT business_date::text, starts_at FROM bm.operations_business_day_for_instant(
         $1,$2,'2026-09-18T23:00:00Z',false
       )`,
      [target.tenantId, target.locationId]
    );
    expect(afterTimezone.rows[0]).toEqual({ business_date: "2026-09-18", starts_at: original.rows[0]?.ends_at });
    const unchanged = await queueQuery<{
      count: number;
      starts_at: Date;
      ends_at: Date;
    }>(
      `SELECT count(*)::int, min(starts_at) AS starts_at, min(ends_at) AS ends_at
         FROM bm.business_days
        WHERE tenant_id=$1 AND location_id=$2 AND business_date='2026-09-17'`,
      [target.tenantId, target.locationId]
    );
    expect(unchanged.rows[0]).toMatchObject({
      count: 1,
      starts_at: original.rows[0]?.starts_at,
      ends_at: original.rows[0]?.ends_at
    });
    expect((await queueQuery<{ count: number }>(
      "SELECT count(*)::int FROM bm.operation_records WHERE tenant_id=$1",
      [target.tenantId]
    )).rows[0]?.count).toBe(0);
  });

  it("converges same-configuration commands on one not-yet-materialized day", async () => {
    const target = await fixture("business-day-concurrency", "UTC", "04:00:00");
    const [first, second] = await Promise.all([
      createSafeDrop(pool, createInput(target, {
        occurredAt: "2026-09-17T12:00:00Z", category: "Reg Safe", pncMachineId: null
      })),
      createSafeDrop(pool, createInput(target, {
        occurredAt: "2026-09-17T13:00:00Z", category: "Liquid Cash", pncMachineId: null
      }))
    ]);
    expect(first.businessDate).toBe("2026-09-17");
    expect(second.businessDate).toBe("2026-09-17");
    expect((await queueQuery<{ count: number }>(
      `SELECT count(*)::int FROM bm.business_days
        WHERE tenant_id=$1 AND location_id=$2 AND business_date='2026-09-17'`,
      [target.tenantId, target.locationId]
    )).rows[0]?.count).toBe(1);
  });

  it("regresses the BM-012 discovered business-day race with distinct Safe Drop commands", async () => {
    const target = await fixture("bm012-business-day-race", "UTC", "04:00:00");
    const firstKey = `bm012-reg-${randomUUID()}`;
    const secondKey = `bm012-liquid-${randomUUID()}`;
    const [first, second] = await Promise.all([
      createSafeDrop(pool, createInput(target, {
        occurredAt: "2027-01-12T12:00:00Z",
        category: "Reg Safe",
        amount: { currency: "USD", minorUnits: "125" },
        pncMachineId: null,
        idempotencyKey: firstKey
      })),
      createSafeDrop(pool, createInput(target, {
        occurredAt: "2027-01-12T13:00:00Z",
        category: "Liquid Cash",
        amount: { currency: "USD", minorUnits: "275" },
        pncMachineId: null,
        idempotencyKey: secondKey
      }))
    ]);
    expect(first.id).not.toBe(second.id);
    expect([first.category, second.category].sort()).toEqual(["Liquid Cash", "Reg Safe"]);
    const witnesses = await queueQuery<{
      business_day_count: number;
      record_count: number;
      shared_day_count: number;
      audit_count: number;
      outbox_count: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM bm.business_days
           WHERE tenant_id=$1 AND location_id=$2 AND business_date='2027-01-12') AS business_day_count,
         (SELECT count(*)::int FROM bm.operation_records
           WHERE tenant_id=$1 AND id=ANY($3::uuid[])) AS record_count,
         (SELECT count(DISTINCT revision.business_day_id)::int
            FROM bm.operation_record_revisions AS revision
           WHERE revision.tenant_id=$1 AND revision.operation_record_id=ANY($3::uuid[])) AS shared_day_count,
         (SELECT count(*)::int FROM bm.audit_events
           WHERE tenant_id=$1 AND record_id=ANY($3::uuid[]) AND record_type='safe_drop') AS audit_count,
         (SELECT count(*)::int FROM bm.outbox_events
           WHERE tenant_id=$1 AND aggregate_id=ANY($3::uuid[])
             AND event_type='operation.changed.v1') AS outbox_count`,
      [target.tenantId, target.locationId, [first.id, second.id]]
    );
    expect(witnesses.rows[0]).toEqual({
      business_day_count: 1,
      record_count: 2,
      shared_day_count: 1,
      audit_count: 2,
      outbox_count: 2
    });
  });

  it("stress-converges both business-day helpers across separate PostgreSQL clients", async () => {
    const dateTarget = await fixture("business-day-for-date-stress", "UTC", "04:00:00");
    const instantTarget = await fixture("business-day-for-instant-stress", "UTC", "04:00:00");
    const dateStatement =
      `SELECT id,business_date::text,starts_at::text,ends_at::text,timezone_snapshot,
              business_day_cutoff_snapshot::text,currency_snapshot,
              currency_precision_snapshot,location_configuration_version,snapshot_version
         FROM bm.operations_business_day_for_date($1,$2,$3::date,true)`;
    const instantStatement =
      `SELECT id,business_date::text,starts_at::text,ends_at::text,timezone_snapshot,
              business_day_cutoff_snapshot::text,currency_snapshot,
              currency_precision_snapshot,location_configuration_version,snapshot_version
         FROM bm.operations_business_day_for_instant($1,$2,$3::timestamptz,true)`;
    type DaySnapshot = {
      id: string;
      business_date: string;
      starts_at: string;
      ends_at: string;
      timezone_snapshot: string;
      business_day_cutoff_snapshot: string;
      currency_snapshot: string;
      currency_precision_snapshot: number;
      location_configuration_version: number;
      snapshot_version: number;
    };

    for (let round = 1; round <= 25; round += 1) {
      const date = `2031-04-${String(round).padStart(2, "0")}`;
      const results = await concurrentQueueQueries<DaySnapshot>(dateStatement, [
        [dateTarget.tenantId, dateTarget.locationId, date],
        [dateTarget.tenantId, dateTarget.locationId, date]
      ]);
      expect(results[0]?.rows).toHaveLength(1);
      expect(results[1]?.rows).toEqual(results[0]?.rows);
    }
    expect((await queueQuery<{ count: number }>(
      `SELECT count(*)::int FROM bm.business_days
        WHERE tenant_id=$1 AND location_id=$2
          AND business_date BETWEEN '2031-04-01' AND '2031-04-25'`,
      [dateTarget.tenantId, dateTarget.locationId]
    )).rows[0]?.count).toBe(25);

    for (let round = 1; round <= 25; round += 1) {
      const day = String(round).padStart(2, "0");
      const occurredAt = `2032-03-${day}T12:00:00Z`;
      const results = await concurrentQueueQueries<DaySnapshot>(instantStatement, [
        [instantTarget.tenantId, instantTarget.locationId, occurredAt],
        [instantTarget.tenantId, instantTarget.locationId, occurredAt]
      ]);
      expect(results[0]?.rows).toHaveLength(1);
      expect(results[1]?.rows).toEqual(results[0]?.rows);
    }
    expect((await queueQuery<{ count: number }>(
      `SELECT count(*)::int FROM bm.business_days
        WHERE tenant_id=$1 AND location_id=$2
          AND business_date BETWEEN '2032-03-01' AND '2032-03-25'`,
      [instantTarget.tenantId, instantTarget.locationId]
    )).rows[0]?.count).toBe(25);

    const fanOutOccurredAt = "2032-05-10T12:00:00Z";
    const fanOut = await concurrentQueueQueries<DaySnapshot>(instantStatement,
      Array.from({ length: 8 }, () => [
        instantTarget.tenantId, instantTarget.locationId, fanOutOccurredAt
      ]));
    expect(fanOut).toHaveLength(8);
    expect(new Set(fanOut.map((result) => result.rows[0]?.id)).size).toBe(1);
    expect(fanOut.every((result) => result.rows[0] !== undefined &&
      JSON.stringify(result.rows[0]) === JSON.stringify(fanOut[0]?.rows[0]))).toBe(true);
    expect((await queueQuery<{ count: number }>(
      `SELECT count(*)::int FROM bm.business_days
        WHERE tenant_id=$1 AND location_id=$2 AND business_date='2032-05-10'`,
      [instantTarget.tenantId, instantTarget.locationId]
    )).rows[0]?.count).toBe(1);
  }, 20_000);

  it("fails a concurrent incompatible calendar establishment closed with BM422", async () => {
    const target = await fixture("business-day-config-race", "UTC", "04:00:00");
    const staleClient = await inspector.connect();
    const currentClient = await inspector.connect();
    const applicationName = `mg04-config-race-${randomUUID()}`;
    try {
      await staleClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await staleClient.query("SET LOCAL ROLE bm_queue_executor");
      expect((await staleClient.query<{ version: number }>(
        "SELECT version FROM bm.locations WHERE tenant_id=$1 AND id=$2",
        [target.tenantId, target.locationId]
      )).rows[0]?.version).toBe(1);
      await withTenantTransaction(pool, target.tenantId, (client) => client.query(
        `UPDATE bm.locations
            SET business_day_cutoff='05:00',currency='USD',currency_precision=2,
                version=version+1,updated_at=statement_timestamp()
          WHERE tenant_id=$1 AND id=$2`,
        [target.tenantId, target.locationId]
      ));
      // R1 locks the location before resolving current configuration. A stale
      // REPEATABLE READ snapshot must fail with the bounded calendar conflict,
      // without persisting a day from superseded current settings.
      await expect(staleClient.query(
        "SELECT * FROM bm.operations_business_day_for_instant($1,$2,'2033-06-15T12:00:00Z',true)",
        [target.tenantId,target.locationId]
      )).rejects.toMatchObject({code:'BM422'});
      await staleClient.query('ROLLBACK');
      expect((await queueQuery<{count:number}>(
        'SELECT count(*)::int AS count FROM bm.business_days WHERE tenant_id=$1 AND location_id=$2',
        [target.tenantId,target.locationId]
      )).rows[0]?.count).toBe(0);
      await staleClient.query('BEGIN');await staleClient.query('SET LOCAL ROLE bm_queue_executor');
      // Retain the original unique-conflict race and all its assertions using
      // an explicit legacy historical snapshot fixture. Current commands can
      // no longer manufacture this stale snapshot through the locked helper.
      const staleWinner = await staleClient.query<{
        id: string;
        business_day_cutoff_snapshot: string;
        currency_snapshot: string;
        location_configuration_version: number;
      }>(
        `INSERT INTO bm.business_days(tenant_id,id,location_id,business_date,starts_at,ends_at,
            timezone_snapshot,business_day_cutoff_snapshot,currency_snapshot,currency_precision_snapshot,location_configuration_version)
         VALUES($1::uuid,bm.operations_deterministic_uuid('business-day',($1::uuid)::text||':'||($2::uuid)::text||':2033-06-15'),$2::uuid,'2033-06-15',
            '2033-06-15T04:00:00Z','2033-06-16T04:00:00Z','UTC','04:00','USD',2,1)
         RETURNING id,business_day_cutoff_snapshot::text,currency_snapshot,location_configuration_version`,
        [target.tenantId, target.locationId]
      );
      expect(staleWinner.rows[0]).toMatchObject({
        business_day_cutoff_snapshot: "04:00:00",
        currency_snapshot: "USD",
        location_configuration_version: 1
      });

      await currentClient.query("BEGIN");
      await currentClient.query("SET LOCAL ROLE bm_queue_executor");
      await currentClient.query("SELECT set_config('application_name',$1,true)", [applicationName]);
      const incompatibleCall = currentClient.query(
        `SELECT * FROM bm.operations_business_day_for_instant(
           $1,$2,'2033-06-15T12:00:00Z'::timestamptz,true
         )`,
        [target.tenantId, target.locationId]
      ).then(
        () => ({ status: "fulfilled" as const }),
        (reason: unknown) => ({ status: "rejected" as const, reason })
      );
      let observedUniqueWait = false;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const activity = await inspector.query<{ wait_event_type: string | null }>(
          `SELECT wait_event_type FROM pg_stat_activity
            WHERE application_name=$1 AND state='active'`,
          [applicationName]
        );
        if (activity.rows[0]?.wait_event_type === "Lock") {
          observedUniqueWait = true;
          break;
        }
      }
      await staleClient.query("COMMIT");
      expect(observedUniqueWait).toBe(true);
      expect(await incompatibleCall).toMatchObject({
        status: "rejected",
        reason: { code: "BM422" }
      });
      await currentClient.query("ROLLBACK");

      const retained = await queueQuery<{
        count: number;
        id: string;
        business_day_cutoff_snapshot: string;
        currency_snapshot: string;
        currency_precision_snapshot: number;
        location_configuration_version: number;
      }>(
        `SELECT count(*) OVER()::int AS count,id::text,
                business_day_cutoff_snapshot::text,currency_snapshot,
                currency_precision_snapshot::int,location_configuration_version::int
           FROM bm.business_days
          WHERE tenant_id=$1 AND location_id=$2 AND business_date='2033-06-15'`,
        [target.tenantId, target.locationId]
      );
      expect(retained.rows[0]).toEqual({
        count: 1,
        id: staleWinner.rows[0]?.id,
        business_day_cutoff_snapshot: "04:00:00",
        currency_snapshot: "USD",
        currency_precision_snapshot: 2,
        location_configuration_version: 1
      });
    } finally {
      await staleClient.query("ROLLBACK").catch(() => undefined);
      await currentClient.query("ROLLBACK").catch(() => undefined);
      staleClient.release();
      currentClient.release();
    }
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
      event_envelope: Record<string, unknown>;
    }>(
      `SELECT record.original_author_kind,revision.actor_kind,
              revision.source_utc_offset_minutes,safe_drop.pnc_machine_label_snapshot,
              evidence.evidence_object_version,audit.actor_id AS audit_actor,
              audit.actor_kind AS audit_kind,audit.support_grant_id AS audit_support,
              outbox.event_type,outbox.payload,
              jsonb_build_object(
                'event_id',outbox.id,
                'type',outbox.event_type,
                'schema_version',outbox.schema_version,
                'tenant_id',outbox.tenant_id,
                'location_id',outbox.location_id,
                'aggregate_id',outbox.aggregate_id,
                'aggregate_version',outbox.aggregate_version,
                'recorded_at',bm.operations_utc_text(outbox.occurred_at),
                'actor',outbox.actor,
                'causation_id',outbox.causation_id,
                'payload',outbox.payload
              ) AS event_envelope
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
    const eventEnvelope = facts.rows[0]?.event_envelope;
    expect(validateOperationChangedEvent(eventEnvelope), eventAjv.errorsText(
      validateOperationChangedEvent.errors
    )).toBe(true);
    expect(eventEnvelope).toMatchObject({
      event_id: created.outboxEventId,
      actor: {
        id: target.owner.userId,
        kind: "user",
        support_grant_id: null
      },
      causation_id: created.commandId,
      recorded_at: created.createdAt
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
    const aboveJsSafe = await createSafeDrop(pool, createInput(target, {
      category: "Reg Safe",
      amount: { currency: "USD", minorUnits: "9007199254740993" },
      pncMachineId: null
    }));
    expect(aboveJsSafe.amount.minorUnits).toBe("9007199254740993");
    for (const minorUnits of ["0", "-1", "1.2", "1e3", "9223372036854775808"]) {
      await assertRejectedCode(unsafeCreateSafeDrop(target, {
        category: "Reg Safe", currency: "USD", minorUnits, pncMachineId: null
      }), "BM422");
    }
    await assertRejectedCode(unsafeCreateSafeDrop(target, {
      category: "Reg Safe", currency: "EUR", minorUnits: "1", pncMachineId: null
    }), "BM422");
    await expect(unsafeCreateSafeDrop(target, {
      category: "PNC Safe", currency: "USD", minorUnits: "1", pncMachineId: null
    })).resolves.toMatchObject({ pncMachineId: target.machineId });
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
    expect(first.businessDay.currency).toBe("USD");
    expect(first.items.every((item) => item.amount.currency === "USD")).toBe(true);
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
    expect(fresh.items.every((item) => item.amount.currency === "USD")).toBe(true);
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

  it("selects the global head before day filtering and preserves a pre-correction snapshot", async () => {
    const target = await fixture("cross-day-same-amount");
    const created = await createSafeDrop(pool, createInput(target, {
      category: "Reg Safe", pncMachineId: null,
      amount: { currency: "USD", minorUnits: "100" }
    }));
    const beforeCorrection = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17"
    });
    const revision2 = await advanceSafeDropRevision(target, created.id, {
      businessDate: "2026-09-18",
      occurredAt: "2026-09-18T12:00:00-04:00",
      category: "Reg Safe",
      minorUnits: "100"
    });

    const historicalA = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      continuation: {
        snapshotId: beforeCorrection.snapshotId,
        asOf: beforeCorrection.asOf
      }
    });
    expect(historicalA.items.map((item) => [item.id, item.version, item.businessDate]))
      .toEqual([[created.id, 1, "2026-09-17"]]);
    expect(historicalA.totals.total.minorUnits).toBe("100");
    expect(historicalA.snapshotId).toBe(beforeCorrection.snapshotId);

    const [freshA, freshB, current] = await Promise.all([
      listSafeDrops(pool, {
        sessionId: target.owner.sessionId,
        locationId: target.locationId,
        businessDate: "2026-09-17"
      }),
      listSafeDrops(pool, {
        sessionId: target.owner.sessionId,
        locationId: target.locationId,
        businessDate: "2026-09-18"
      }),
      getSafeDrop(pool, {
        sessionId: target.owner.sessionId,
        locationId: target.locationId,
        recordId: created.id
      })
    ]);
    expect(freshA.items).toEqual([]);
    expect(freshA.totals.total.minorUnits).toBe("0");
    expect(freshB.items.map((item) => [item.id, item.version, item.amount.minorUnits]))
      .toEqual([[created.id, 2, "100"]]);
    expect(freshB.totals.total.minorUnits).toBe("100");
    expect(current).toMatchObject({
      id: created.id, version: 2, businessDate: "2026-09-18", status: "active"
    });
    const storedHead = await queueQuery<{ current_revision_id: string }>(
      "SELECT current_revision_id FROM bm.operation_records WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, created.id]
    );
    expect(storedHead.rows[0]?.current_revision_id).toBe(revision2);
  });

  it("uses only the changed-amount/category global head for totals and PNC selection", async () => {
    const target = await fixture("cross-day-changed-facts");
    const created = await createSafeDrop(pool, createInput(target, {
      occurredAt: "2026-09-17T12:00:00-04:00",
      category: "PNC Safe",
      amount: { currency: "USD", minorUnits: "100" }
    }));
    await advanceSafeDropRevision(target, created.id, {
      businessDate: "2026-09-18",
      occurredAt: "2026-09-18T12:00:00-04:00",
      category: "Reg Safe",
      minorUnits: "250"
    });
    const [dayA, dayB] = await Promise.all([
      listSafeDrops(pool, {
        sessionId: target.owner.sessionId,
        locationId: target.locationId,
        businessDate: "2026-09-17"
      }),
      listSafeDrops(pool, {
        sessionId: target.owner.sessionId,
        locationId: target.locationId,
        businessDate: "2026-09-18"
      })
    ]);
    expect(dayA.items).toEqual([]);
    expect(dayA.totals).toMatchObject({
      pncSafe: { minorUnits: "0" }, regSafe: { minorUnits: "0" }, total: { minorUnits: "0" }
    });
    expect(dayB.items).toHaveLength(1);
    expect(dayB.items[0]).toMatchObject({
      id: created.id, version: 2, category: "Reg Safe", amount: { minorUnits: "250" }
    });
    expect(dayB.totals).toMatchObject({
      pncSafe: { minorUnits: "0" }, regSafe: { minorUnits: "250" }, total: { minorUnits: "250" }
    });

    const historicalPnc = await queueQuery<{ operation_record_id: string }>(
      `SELECT safe_drop.operation_record_id
         FROM bm.safe_drop_revisions AS safe_drop
         JOIN bm.operation_records AS record
           ON record.tenant_id=safe_drop.tenant_id
          AND record.id=safe_drop.operation_record_id
          AND record.current_revision_id=safe_drop.operation_revision_id
          AND record.current_state='active'
        WHERE safe_drop.tenant_id=$1 AND safe_drop.location_id=$2
          AND safe_drop.pnc_machine_id=$3 AND safe_drop.category='PNC Safe'
          AND safe_drop.occurred_at >= '2026-09-17T04:00:00-04:00'::timestamptz
          AND safe_drop.occurred_at < '2026-09-18T04:00:00-04:00'::timestamptz`,
      [target.tenantId, target.locationId, target.machineId]
    );
    expect(historicalPnc.rows).toEqual([]);
  });

  it("does not resurrect an active historical day when the global head is cancelled", async () => {
    const target = await fixture("cross-day-cancelled-head");
    const created = await createSafeDrop(pool, createInput(target, {
      category: "Liquid Cash", pncMachineId: null,
      amount: { currency: "USD", minorUnits: "100" }
    }));
    await advanceSafeDropRevision(target, created.id, {
      businessDate: "2026-09-18",
      occurredAt: "2026-09-18T12:00:00-04:00",
      state: "cancelled",
      category: "Liquid Cash",
      minorUnits: "100"
    });
    const [dayA, dayB] = await Promise.all([
      listSafeDrops(pool, {
        sessionId: target.owner.sessionId,
        locationId: target.locationId,
        businessDate: "2026-09-17"
      }),
      listSafeDrops(pool, {
        sessionId: target.owner.sessionId,
        locationId: target.locationId,
        businessDate: "2026-09-18"
      })
    ]);
    expect(dayA.items).toEqual([]);
    expect(dayA.totals.total.minorUnits).toBe("0");
    expect(dayB.items).toEqual([]);
    expect(dayB.totals.total.minorUnits).toBe("0");
  });

  it("projects a many-row evidence-linked page with the set-based list path", async () => {
    const target = await fixture("set-based-page", "UTC");
    const evidenceId = await cleanEvidence(target);
    await Promise.all(Array.from({ length: 12 }, (_, index) => createSafeDrop(pool, createInput(target, {
      occurredAt: `2026-09-17T${String(8 + Math.floor(index / 4)).padStart(2, "0")}:${String(
        (index % 4) * 10
      ).padStart(2, "0")}:00Z`,
      category: index % 2 === 0 ? "Reg Safe" : "Liquid Cash",
      pncMachineId: null,
      evidenceIds: [evidenceId],
      amount: { currency: "USD", minorUnits: String(index + 1) }
    }))));
    const listed = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      limit: 10
    });
    expect(listed.items).toHaveLength(10);
    expect(listed.items.every((item) =>
      item.evidenceIds.length === 1 && item.evidenceIds[0] === evidenceId
    )).toBe(true);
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
      occurredAt: new Date(now).toISOString(),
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
        work_authority_kind: "operations_permission",
        asserted_shift_assignment_id: assignmentId
      },
      {
        operation_record_id: managerRecord.id,
        work_authority_kind: "operations_permission",
        asserted_shift_assignment_id: null
      }
    ]));
  });

  it("treats published shifts as optional Safe Drop attribution", async () => {
    const target = await fixture("live-grace-negative", "UTC");
    const preShift = await employee(target, "mg04-pre-grace-employee");
    const postShift = await employee(target, "mg04-post-grace-employee");
    if (preShift.employeeLocationId === undefined || postShift.employeeLocationId === undefined) {
      throw new Error("Employee location missing.");
    }
    for (const actor of [preShift, postShift]) {
      await grant(target, actor.membershipId, "operations", ["create"]);
      await grant(target, actor.membershipId, "schedules", ["create"]);
    }
    const now = Math.floor(Date.now() / 1000) * 1000;
    const preStart = new Date(now + 15 * 60_000);
    const preEnd = new Date(now + 45 * 60_000);
    const postStart = new Date(now - 45 * 60_000);
    const postEnd = new Date(now - 15 * 60_000);
    const draft = await createScheduleVersion(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      label: "Synthetic MG-04 grace negative control",
      idempotencyKey: randomUUID()
    });
    const published = await publishScheduleVersion(pool, {
      sessionId: target.owner.sessionId,
      scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [
        {
          employeeLocationId: preShift.employeeLocationId,
          localDate: preStart.toISOString().slice(0, 10),
          localStartAt: preStart.toISOString().slice(0, 19),
          localEndAt: preEnd.toISOString().slice(0, 19),
          resolvedStartAt: preStart.toISOString(),
          resolvedEndAt: preEnd.toISOString(),
          startUtcOffsetSeconds: 0,
          endUtcOffsetSeconds: 0,
          responsibilities: ["operations"],
          overlapApproved: false
        },
        {
          employeeLocationId: postShift.employeeLocationId,
          localDate: postStart.toISOString().slice(0, 10),
          localStartAt: postStart.toISOString().slice(0, 19),
          localEndAt: postEnd.toISOString().slice(0, 19),
          resolvedStartAt: postStart.toISOString(),
          resolvedEndAt: postEnd.toISOString(),
          startUtcOffsetSeconds: 0,
          endUtcOffsetSeconds: 0,
          responsibilities: ["operations"],
          overlapApproved: false
        }
      ],
      idempotencyKey: randomUUID()
    });
    const live = await queueQuery<{ pre_allowed: boolean; post_allowed: boolean }>(
      `SELECT
         COALESCE((bm.evaluate_live_subject_fact_at(
           $1,$2,$4,'create',ARRAY['operations.*']::text[],statement_timestamp()
         )->>'allowed')::boolean,false) AS pre_allowed,
         COALESCE((bm.evaluate_live_subject_fact_at(
           $1,$3,$4,'create',ARRAY['operations.*']::text[],statement_timestamp()
         )->>'allowed')::boolean,false) AS post_allowed`,
      [target.tenantId, preShift.membershipId, postShift.membershipId, target.locationId]
    );
    expect(live.rows[0]).toEqual({ pre_allowed: true, post_allowed: true });
    for (const actor of [preShift, postShift]) {
      await expect(createSafeDrop(pool, createInput(target, {
        sessionId: actor.sessionId,
        occurredAt: new Date(now).toISOString(),
        category: "Reg Safe",
        pncMachineId: null
      }))).resolves.toMatchObject({ originalAuthorId: actor.membershipId });
    }
    const preAssignmentId = published.assignmentIds[0];
    const postAssignmentId = published.assignmentIds[1];
    if (preAssignmentId === undefined || postAssignmentId === undefined) {
      throw new Error("Published assignments missing.");
    }
    await assertRejectedCode(createSafeDrop(pool, createInput(target, {
      sessionId: preShift.sessionId,
      occurredAt: new Date(preStart.getTime() + 60_000).toISOString(),
      shiftAssignmentId: postAssignmentId,
      category: "Reg Safe",
      pncMachineId: null
    })), "BM422");
  });

  it("uses exact-location permission without requiring temporary or published coverage", async () => {
    const target = await fixture("employee-coverage");
    const covered = await employee(target, "mg04-covered-employee");
    const uncovered = await employee(target, "mg04-uncovered-employee");
    const historical = await employee(target, "mg04-historical-employee");
    const coveredPermissionId = await grant(target, covered.membershipId, "operations", ["view", "create"]);
    await grant(target, covered.membershipId, "schedules", ["view", "create"]);
    await grant(target, uncovered.membershipId, "operations", ["create"]);
    await grant(target, uncovered.membershipId, "schedules", ["create"]);
    await grant(target, historical.membershipId, "operations", ["create"]);
    await grant(target, historical.membershipId, "schedules", ["create"]);
    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET status='inactive',active_until='2020-12-31',version=version+1,
              updated_at=statement_timestamp()
        WHERE tenant_id=$1 AND employee_membership_id=$2 AND location_id=$3`,
      [target.tenantId, historical.membershipId, target.locationId]
    );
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
      occurredAt: new Date().toISOString(),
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
      work_authority_kind: "operations_permission",
      work_authority_id: coveredPermissionId,
      employee_location_assignment_id: covered.employeeLocationId,
      asserted_shift_assignment_id: null
    });
    await assertRejectedCode(createSafeDrop(pool, createInput(target, {
      sessionId: covered.sessionId,
      occurredAt: new Date().toISOString(),
      category: "Reg Safe",
      pncMachineId: null,
      shiftAssignmentId: randomUUID()
    })), "BM422");
    await expect(createSafeDrop(pool, createInput(target, {
      sessionId: covered.sessionId,
      occurredAt: new Date(Date.now() + 31 * 60_000).toISOString(),
      category: "Reg Safe",
      pncMachineId: null
    }))).resolves.toMatchObject({ originalAuthorId: covered.membershipId });
    await revokeTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      temporaryCoverageGrantId: coverage.temporaryCoverageGrantId,
      expectedVersion: coverage.version,
      reason: "Synthetic MG-04 work-coverage revocation",
      idempotencyKey: randomUUID()
    });
    await expect(createSafeDrop(pool, createInput(target, {
      sessionId: covered.sessionId,
      occurredAt: new Date().toISOString(),
      category: "Reg Safe",
      pncMachineId: null
    }))).resolves.toMatchObject({ originalAuthorId: covered.membershipId });
    await expect(createSafeDrop(pool, createInput(target, {
      sessionId: uncovered.sessionId,
      category: "Reg Safe",
      pncMachineId: null
    }))).resolves.toMatchObject({ originalAuthorId: uncovered.membershipId });
    await assertRejectedCode(createSafeDrop(pool, createInput(target, {
      sessionId: historical.sessionId,
      occurredAt: "2020-06-01T12:00:00-04:00",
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
      event_actor: { id: string; kind: string; support_grant_id: string };
      causation_id: string;
    }>(
      `SELECT record.original_author_kind,revision.actor_user_id,revision.actor_kind,
              revision.support_grant_id,audit.actor_id AS audit_actor,audit.actor_kind AS audit_kind,
              outbox.actor AS event_actor,outbox.causation_id
         FROM bm.operation_records AS record
         JOIN bm.operation_record_revisions AS revision
           ON revision.tenant_id=record.tenant_id AND revision.id=record.current_revision_id
          JOIN bm.audit_events AS audit
            ON audit.tenant_id=record.tenant_id AND audit.record_id=record.id
          JOIN bm.outbox_events AS outbox
            ON outbox.tenant_id=record.tenant_id AND outbox.id=$3
         WHERE record.tenant_id=$1 AND record.id=$2`,
      [target.tenantId, supportRecord.id, supportRecord.outboxEventId]
    );
    expect(provenance.rows[0]).toEqual({
      original_author_kind: "support_user",
      actor_user_id: full.administratorId,
      actor_kind: "support",
      support_grant_id: full.grantId,
      audit_actor: full.administratorId,
      audit_kind: "support",
      event_actor: {
        id: full.administratorId,
        kind: "support",
        support_grant_id: full.grantId
      },
      causation_id: supportRecord.commandId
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
  it("installs deferred Safe Drop head and subtype integrity constraints", async () => {
    const triggers = await inspector.query<{
      trigger_name: string;
      table_name: string;
      constraint_bound: boolean;
      function_bound: boolean;
      trigger_type: number;
      enabled: string;
      deferrable: boolean;
      initially_deferred: boolean;
    }>(
      `SELECT trigger.tgname AS trigger_name,class.relname AS table_name,
              trigger.tgconstraint <> 0 AND constraint_record.oid=trigger.tgconstraint AND
                constraint_record.conrelid=trigger.tgrelid AND
                constraint_record.conname=trigger.tgname AS constraint_bound,
              trigger.tgfoid=CASE trigger.tgname
                WHEN 'operation_records_safe_drop_head_complete'
                  THEN 'bm.enforce_safe_drop_current_head()'::regprocedure
                WHEN 'safe_drop_revisions_identity_consistent'
                  THEN 'bm.enforce_safe_drop_revision_consistency()'::regprocedure
              END AS function_bound,
              trigger.tgtype::integer AS trigger_type,
              trigger.tgenabled AS enabled,
              trigger.tgdeferrable AND constraint_record.condeferrable AS deferrable,
              trigger.tginitdeferred AND constraint_record.condeferred AS initially_deferred
         FROM pg_trigger AS trigger
         JOIN pg_class AS class ON class.oid=trigger.tgrelid
         JOIN pg_constraint AS constraint_record
           ON constraint_record.oid=trigger.tgconstraint
        WHERE class.relnamespace='bm'::regnamespace
          AND trigger.tgname=ANY($1::text[])
        ORDER BY trigger.tgname`,
      [["operation_records_safe_drop_head_complete",
        "safe_drop_revisions_identity_consistent"]]
    );
    expect(triggers.rows).toEqual([
      {
        trigger_name: "operation_records_safe_drop_head_complete",
        table_name: "operation_records",
        constraint_bound: true,
        function_bound: true,
        trigger_type: 21,
        enabled: "O",
        deferrable: true,
        initially_deferred: true
      },
      {
        trigger_name: "safe_drop_revisions_identity_consistent",
        table_name: "safe_drop_revisions",
        constraint_bound: true,
        function_bound: true,
        trigger_type: 5,
        enabled: "O",
        deferrable: true,
        initially_deferred: true
      }
    ]);

    const functions = await inspector.query<{
      function_name: string;
      owner: string;
      owner_can_login: boolean;
      security_definer: boolean;
      search_path: string;
      runtime_executable: boolean;
      direct_runtime_execute_acl: boolean;
    }>(
      `SELECT procedure.proname AS function_name,
              pg_get_userbyid(procedure.proowner) AS owner,
              role.rolcanlogin AS owner_can_login,
              procedure.prosecdef AS security_definer,
              array_to_string(procedure.proconfig,',') AS search_path,
              has_function_privilege('bm_app',procedure.oid,'EXECUTE') OR
              has_function_privilege('bm_worker',procedure.oid,'EXECUTE') OR
              has_function_privilege('public',procedure.oid,'EXECUTE') AS runtime_executable,
              EXISTS (
                SELECT 1
                  FROM aclexplode(COALESCE(
                    procedure.proacl,acldefault('f',procedure.proowner)
                  )) AS acl
                 WHERE acl.privilege_type='EXECUTE'
                   AND acl.grantee=ANY(ARRAY[
                     0::oid,'bm_app'::regrole::oid,'bm_worker'::regrole::oid
                   ])
              ) AS direct_runtime_execute_acl
         FROM pg_proc AS procedure
         JOIN pg_roles AS role ON role.oid=procedure.proowner
        WHERE procedure.pronamespace='bm'::regnamespace
          AND procedure.proname=ANY($1::text[])
        ORDER BY procedure.proname`,
      [["enforce_safe_drop_current_head", "enforce_safe_drop_revision_consistency"]]
    );
    expect(functions.rows).toEqual([
      {
        function_name: "enforce_safe_drop_current_head",
        owner: "bm_queue_executor",
        owner_can_login: false,
        security_definer: false,
        search_path: "search_path=pg_catalog",
        runtime_executable: false,
        direct_runtime_execute_acl: false
      },
      {
        function_name: "enforce_safe_drop_revision_consistency",
        owner: "bm_queue_executor",
        owner_can_login: false,
        security_definer: false,
        search_path: "search_path=pg_catalog",
        runtime_executable: false,
        direct_runtime_execute_acl: false
      }
    ]);
  });

  it("rejects a raw EUR subtype for a frozen USD day and rolls back every witness", async () => {
    const target = await fixture("raw-currency-integrity");
    const record = await createSafeDrop(pool, createInput(target, {
      category: "Reg Safe", pncMachineId: null
    }));
    const originalHead = (await queueQuery<{ current_revision_id: string }>(
      `SELECT current_revision_id FROM bm.operation_records
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, record.id]
    )).rows[0]?.current_revision_id;
    if (originalHead === undefined) throw new Error("Raw currency fixture head missing.");
    const witnesses: RawRollbackWitnesses = {
      revisionId: randomUUID(),
      economicEventId: randomUUID(),
      auditId: randomUUID(),
      outboxId: randomUUID(),
      idempotencyKey: randomUUID()
    };
    await expect(commitRawSuccessor(target, record.id, rawNonPncSubtype("Reg Safe", {
      currency: "EUR"
    }), witnesses)).rejects.toMatchObject({
      code: "23514",
      message: "safe drop subtype currency must match its frozen business day and economic event"
    });

    const rollback = await queueQuery<{
      current_version: number;
      current_revision_id: string;
      revision_rows: number;
      subtype_rows: number;
      economic_rows: number;
      audit_rows: number;
      outbox_rows: number;
      idempotency_rows: number;
    }>(
      `SELECT record.current_version,record.current_revision_id,
              (SELECT count(*)::int FROM bm.operation_record_revisions
                WHERE tenant_id=$1 AND id=$3) AS revision_rows,
              (SELECT count(*)::int FROM bm.safe_drop_revisions
                WHERE tenant_id=$1 AND operation_revision_id=$3) AS subtype_rows,
              (SELECT count(*)::int FROM bm.economic_events
                WHERE tenant_id=$1 AND id=$4) AS economic_rows,
              (SELECT count(*)::int FROM bm.audit_events
                WHERE tenant_id=$1 AND id=$5) AS audit_rows,
              (SELECT count(*)::int FROM bm.outbox_events
                WHERE tenant_id=$1 AND id=$6) AS outbox_rows,
              (SELECT count(*)::int FROM bm.idempotency_records
                WHERE tenant_id=$1 AND actor_id=$7
                  AND operation='operations.safe_drop.correct'
                  AND idempotency_key=$8) AS idempotency_rows
         FROM bm.operation_records AS record
        WHERE record.tenant_id=$1 AND record.id=$2`,
      [target.tenantId, record.id, witnesses.revisionId, witnesses.economicEventId,
        witnesses.auditId, witnesses.outboxId, target.owner.userId, witnesses.idempotencyKey]
    );
    expect(rollback.rows[0]).toEqual({
      current_version: 1,
      current_revision_id: originalHead,
      revision_rows: 0,
      subtype_rows: 0,
      economic_rows: 0,
      audit_rows: 0,
      outbox_rows: 0,
      idempotency_rows: 0
    });

    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      `UPDATE bm.locations
          SET currency='CAD',version=version+1,updated_at=statement_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, target.locationId]
    ));
    await expect(commitRawSuccessor(
      target, record.id, rawNonPncSubtype("Reg Safe")
    )).resolves.toEqual(expect.any(String));
    await expect(commitRawSuccessor(target, record.id, rawNonPncSubtype("Reg Safe", {
      currency: "EUR"
    }))).rejects.toMatchObject({ code: "23514" });

    const projection = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17"
    });
    expect(projection.businessDay.currency).toBe("USD");
    expect(projection.items).toHaveLength(1);
    expect(projection.items.every((item) => item.amount.currency === "USD")).toBe(true);
    expect([
      projection.totals.pncSafe.currency,
      projection.totals.regSafe.currency,
      projection.totals.liquidCash.currency,
      projection.totals.total.currency
    ]).toEqual(["USD", "USD", "USD", "USD"]);
  });

  it("rejects every forged PNC snapshot fact and irrelevant non-PNC machine metadata", async () => {
    const target = await fixture("raw-pnc-snapshot-integrity");
    const machine = await readMachineSnapshot(target);
    const snapshotAttacks: readonly Partial<RawSubtypeValues>[] = [
      { pncMachineVersion: machine.version + 1 },
      { pncMachineLabel: "Forged machine label" },
      { pncMachineExternalReference: "forged-provider-reference" },
      { pncMachineActiveFrom: "2020-01-02T00:00:00Z" },
      { pncMachineActiveUntil: "2026-09-18T00:00:00Z" }
    ];
    for (const attack of snapshotAttacks) {
      const record = await createSafeDrop(pool, createInput(target, {
        category: "Reg Safe", pncMachineId: null
      }));
      await expect(commitRawSuccessor(
        target, record.id, rawPncSubtype(machine, undefined, attack)
      )).rejects.toMatchObject({
        code: "23514",
        message: "PNC Safe subtype snapshot must match the authoritative machine"
      });
    }

    const futureMachineId = randomUUID();
    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      `INSERT INTO bm.pnc_machines
         (tenant_id,id,location_id,label,external_reference,active_from)
       VALUES ($1,$2,$3,'Future PNC','future-pnc','2026-09-17T16:00:00Z')`,
      [target.tenantId, futureMachineId, target.locationId]
    ));
    const futureMachine = await readMachineSnapshot(target, futureMachineId);
    const ineffectiveRecord = await createSafeDrop(pool, createInput(target, {
      category: "Reg Safe", pncMachineId: null
    }));
    await expect(commitRawSuccessor(target, ineffectiveRecord.id, rawPncSubtype(
      futureMachine, "2026-09-17T15:59:59.999999Z"
    ))).rejects.toMatchObject({
      code: "23514",
      message: "PNC Safe machine must be effective at the generic revision occurrence"
    });

    const wrongLocationMachineId = randomUUID();
    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      `INSERT INTO bm.pnc_machines
         (tenant_id,id,location_id,label,external_reference,active_from)
       VALUES ($1,$2,$3,'Wrong location PNC','wrong-location','2020-01-01T00:00:00Z')`,
      [target.tenantId, wrongLocationMachineId, target.otherLocationId]
    ));
    const wrongLocationRecord = await createSafeDrop(pool, createInput(target, {
      category: "Reg Safe", pncMachineId: null
    }));
    await expect(commitRawSuccessor(target, wrongLocationRecord.id, rawPncSubtype({
      id: wrongLocationMachineId,
      version: 1,
      label: "Wrong location PNC",
      externalReference: "wrong-location",
      activeFrom: "2020-01-01T00:00:00Z",
      activeUntil: null
    }))).rejects.toMatchObject({ code: "23503" });

    const foreign = await fixture("raw-pnc-snapshot-foreign");
    const foreignMachine = await readMachineSnapshot(foreign);
    const crossTenantRecord = await createSafeDrop(pool, createInput(target, {
      category: "Reg Safe", pncMachineId: null
    }));
    await expect(commitRawSuccessor(
      target, crossTenantRecord.id, rawPncSubtype(foreignMachine)
    )).rejects.toMatchObject({ code: "23503" });

    for (const category of ["Reg Safe", "Liquid Cash"] as const) {
      const record = await createSafeDrop(pool, createInput(target, {
        category, pncMachineId: null
      }));
      await expect(commitRawSuccessor(target, record.id, rawNonPncSubtype(category, {
        pncMachineVersion: 999,
        pncMachineLabel: "Stray PNC metadata"
      }))).rejects.toMatchObject({ code: "23514" });
    }
    const incompleteRecord = await createSafeDrop(pool, createInput(target, {
      category: "Reg Safe", pncMachineId: null
    }));
    await expect(commitRawSuccessor(target, incompleteRecord.id, rawPncSubtype(machine, undefined, {
      pncMachineVersion: null,
      pncMachineLabel: null,
      pncMachineActiveFrom: null
    }))).rejects.toMatchObject({ code: "23514" });
  });

  it("enforces PNC half-open machine windows and preserves historical snapshots", async () => {
    const target = await fixture("raw-pnc-boundaries");
    const boundedMachineId = randomUUID();
    const unboundedMachineId = randomUUID();
    await withTenantTransaction(pool, target.tenantId, async (client) => {
      await client.query(
        `INSERT INTO bm.pnc_machines
           (tenant_id,id,location_id,label,external_reference,active_from,active_until)
         VALUES ($1,$2,$3,'Bounded PNC','bounded-provider',
                 '2026-09-17T16:00:00Z','2026-09-17T18:00:00Z')`,
        [target.tenantId, boundedMachineId, target.locationId]
      );
      await client.query(
        `INSERT INTO bm.pnc_machines
           (tenant_id,id,location_id,label,external_reference,active_from,active_until)
         VALUES ($1,$2,$3,'Unbounded PNC','unbounded-provider',
                 '2026-09-17T16:00:00Z',NULL)`,
        [target.tenantId, unboundedMachineId, target.locationId]
      );
    });
    const bounded = await readMachineSnapshot(target, boundedMachineId);
    const unbounded = await readMachineSnapshot(target, unboundedMachineId);
    const base = async () => createSafeDrop(pool, createInput(target, {
      category: "Reg Safe", pncMachineId: null
    }));

    const beforeStart = await base();
    await expect(commitRawSuccessor(target, beforeStart.id, rawPncSubtype(
      bounded, "2026-09-17T15:59:59.999999Z"
    ))).rejects.toMatchObject({ code: "23514" });

    const exactStart = await base();
    const exactStartRevision = await commitRawSuccessor(target, exactStart.id, rawPncSubtype(
      bounded, "2026-09-17T16:00:00Z"
    ));
    const beforeEnd = await base();
    await expect(commitRawSuccessor(target, beforeEnd.id, rawPncSubtype(
      bounded, "2026-09-17T17:59:59.999999Z"
    ))).resolves.toEqual(expect.any(String));

    const exactEnd = await base();
    await expect(commitRawSuccessor(target, exactEnd.id, rawPncSubtype(
      bounded, "2026-09-17T18:00:00Z"
    ))).rejects.toMatchObject({ code: "23514" });

    const noUpperBound = await base();
    await expect(commitRawSuccessor(target, noUpperBound.id, rawPncSubtype(
      unbounded, "2026-09-18T07:59:59.999999Z"
    ))).resolves.toEqual(expect.any(String));

    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      `UPDATE bm.pnc_machines
          SET version=version+1,label='Bounded PNC renamed',
              external_reference='bounded-provider-v2',
              active_until='2026-09-17T17:00:00Z',updated_at=statement_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, boundedMachineId]
    ));
    const historical = await queueQuery<{
      version: number;
      label: string;
      external_reference: string | null;
      active_from: string;
      active_until: string | null;
    }>(
      `SELECT pnc_machine_version AS version,pnc_machine_label_snapshot AS label,
              pnc_machine_external_reference_snapshot AS external_reference,
              pnc_machine_active_from_snapshot::text AS active_from,
              pnc_machine_active_until_snapshot::text AS active_until
         FROM bm.safe_drop_revisions
        WHERE tenant_id=$1 AND operation_revision_id=$2`,
      [target.tenantId, exactStartRevision]
    );
    expect(historical.rows[0]).toEqual({
      version: bounded.version,
      label: bounded.label,
      external_reference: bounded.externalReference,
      active_from: bounded.activeFrom,
      active_until: bounded.activeUntil
    });

    const updatedMachine = await readMachineSnapshot(target, boundedMachineId);
    await expect(commitRawSuccessor(target, exactStart.id, rawPncSubtype(
      updatedMachine, "2026-09-17T16:30:00Z"
    ))).resolves.toEqual(expect.any(String));
    const allSnapshots = await queueQuery<{ version: number; label: string }>(
      `SELECT pnc_machine_version AS version,pnc_machine_label_snapshot AS label
         FROM bm.safe_drop_revisions
        WHERE tenant_id=$1 AND operation_record_id=$2
        ORDER BY operation_revision_id`,
      [target.tenantId, exactStart.id]
    );
    expect(allSnapshots.rows).toEqual(expect.arrayContaining([
      { version: bounded.version, label: bounded.label },
      { version: updatedMachine.version, label: updatedMachine.label }
    ]));
  });

  it("rejects an incomplete privileged current head at SET CONSTRAINTS and COMMIT", async () => {
    const target = await fixture("head-completeness-negative-control");

    const attack = async (forceImmediate: boolean): Promise<void> => {
      const record = await createSafeDrop(pool, createInput(target, {
        category: "Reg Safe", pncMachineId: null
      }));
      const original = await queueQuery<{ current_revision_id: string }>(
        `SELECT current_revision_id FROM bm.operation_records
          WHERE tenant_id=$1 AND id=$2`,
        [target.tenantId, record.id]
      );
      const originalRevisionId = original.rows[0]?.current_revision_id;
      if (originalRevisionId === undefined) throw new Error("Original head fixture missing.");
      const invalidRevisionId = randomUUID();
      const client = await inspector.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE bm_queue_executor");
        await client.query(
          `INSERT INTO bm.operation_record_revisions
             (tenant_id,id,location_id,operation_record_id,version,predecessor_revision_id,
              actor_user_id,actor_kind,support_grant_id,saved_at,state,change,business_day_id,
              occurred_at,source_utc_offset_minutes,employee_location_assignment_id,
              permission_grant_id,permission_grant_version,work_authority_kind,
              work_authority_id,work_authority_version,asserted_shift_assignment_id,command_id,notes)
           SELECT revision.tenant_id,$3,revision.location_id,revision.operation_record_id,
                  revision.version+1,revision.id,revision.actor_user_id,revision.actor_kind,
                  revision.support_grant_id,statement_timestamp(),'active','corrected',
                  revision.business_day_id,revision.occurred_at,
                  revision.source_utc_offset_minutes,revision.employee_location_assignment_id,
                  revision.permission_grant_id,revision.permission_grant_version,
                  revision.work_authority_kind,revision.work_authority_id,
                  revision.work_authority_version,revision.asserted_shift_assignment_id,
                  gen_random_uuid(),revision.notes
             FROM bm.operation_record_revisions AS revision
            WHERE revision.tenant_id=$1
              AND revision.operation_record_id=$2
              AND revision.id=$4`,
          [target.tenantId, record.id, invalidRevisionId, originalRevisionId]
        );
        await client.query(
          `UPDATE bm.operation_records
              SET current_revision_id=$3,current_version=2,current_state='active',
                  updated_at=statement_timestamp()
            WHERE tenant_id=$1 AND id=$2`,
          [target.tenantId, record.id, invalidRevisionId]
        );
        if (forceImmediate) {
          await expect(client.query(
            "SET CONSTRAINTS bm.operation_records_safe_drop_head_complete IMMEDIATE"
          )).rejects.toMatchObject({ code: "23514" });
        } else {
          await expect(client.query("COMMIT")).rejects.toMatchObject({ code: "23514" });
        }
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
      const retained = await queueQuery<{ current_revision_id: string; version_two_rows: number }>(
        `SELECT record.current_revision_id,
                (SELECT count(*)::int FROM bm.operation_record_revisions AS revision
                  WHERE revision.tenant_id=record.tenant_id
                    AND revision.operation_record_id=record.id
                    AND revision.version=2) AS version_two_rows
           FROM bm.operation_records AS record
          WHERE record.tenant_id=$1 AND record.id=$2`,
        [target.tenantId, record.id]
      );
      expect(retained.rows[0]).toEqual({
        current_revision_id: originalRevisionId,
        version_two_rows: 0
      });
    };

    await attack(true);
    await attack(false);
  });

  it("rejects inconsistent subtype identity and accepts a complete future head", async () => {
    const target = await fixture("subtype-consistency");
    const records: Awaited<ReturnType<typeof createSafeDrop>>[] = [];
    for (let index = 0; index < 6; index += 1) {
      records.push(await createSafeDrop(pool, createInput(target, {
        category: "Reg Safe", pncMachineId: null
      })));
    }
    const [recordA, recordB, recordC, recordD, recordE, recordF] = records;
    if (recordA === undefined || recordB === undefined || recordC === undefined ||
        recordD === undefined || recordE === undefined || recordF === undefined) {
      throw new Error("Subtype consistency fixtures missing.");
    }
    const nextDay = await queueQuery<{ id: string }>(
      `SELECT id FROM bm.operations_business_day_for_date($1,$2,'2026-09-18'::date,true)`,
      [target.tenantId, target.locationId]
    );
    const nextDayId = nextDay.rows[0]?.id;
    if (nextDayId === undefined) throw new Error("Next business day fixture missing.");

    await assertRejectedCode(advanceWithSubtypeOverrides(target, recordA.id, {
      operationRecordId: recordB.id
    }), "23514");
    await assertRejectedCode(advanceWithSubtypeOverrides(target, recordC.id, {
      locationId: target.otherLocationId
    }), "23503");
    await assertRejectedCode(advanceWithSubtypeOverrides(target, recordD.id, {
      businessDayId: nextDayId
    }), "23514");
    await assertRejectedCode(advanceWithSubtypeOverrides(target, recordE.id, {
      occurredAt: "2026-09-17T12:01:00-04:00"
    }), "23514");

    const rolledBack = await queueQuery<{
      advanced_records: number;
      successor_revisions: number;
    }>(
      `SELECT count(*) FILTER (WHERE record.current_version <> 1)::int AS advanced_records,
              (SELECT count(*)::int FROM bm.operation_record_revisions AS revision
                WHERE revision.tenant_id=$1 AND revision.version=2) AS successor_revisions
         FROM bm.operation_records AS record
        WHERE record.tenant_id=$1`,
      [target.tenantId]
    );
    expect(rolledBack.rows[0]).toEqual({ advanced_records: 0, successor_revisions: 0 });

    const validRevisionId = await advanceWithSubtypeOverrides(target, recordF.id);
    const current = await queueQuery<{
      current_revision_id: string;
      current_version: number;
      subtype_count: number;
    }>(
      `SELECT record.current_revision_id,record.current_version,
              count(safe_drop.operation_revision_id)::int AS subtype_count
         FROM bm.operation_records AS record
         JOIN bm.safe_drop_revisions AS safe_drop
           ON safe_drop.tenant_id=record.tenant_id
          AND safe_drop.operation_revision_id=record.current_revision_id
        WHERE record.tenant_id=$1 AND record.id=$2
        GROUP BY record.current_revision_id,record.current_version`,
      [target.tenantId, recordF.id]
    );
    expect(current.rows[0]).toEqual({
      current_revision_id: validRevisionId,
      current_version: 2,
      subtype_count: 1
    });
    const projection = await listSafeDrops(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17"
    });
    expect(projection.items).toHaveLength(6);
    expect(projection.items.filter((item) => item.id === recordF.id)).toHaveLength(1);
    expect(projection.totals.total.minorUnits).toBe("700");
  });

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
        "operation_record_revisions", "operation_revision_evidence", "safe_drop_revisions",
        "safe_drop_cancellations"]]
    );
    expect(tables.rows).toHaveLength(7);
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
        "operation_record_revisions", "operation_revision_evidence", "safe_drop_revisions",
        "safe_drop_cancellations"]]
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
      [["cancel_safe_drop", "correct_safe_drop", "create_safe_drop", "get_safe_drop",
        "list_safe_drop_revisions", "list_safe_drops"]]
    );
    // Migration 274 adds the correct_safe_drop form that carries the chosen PNC day.
    expect(functions.rows).toHaveLength(8);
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
      "UPDATE bm.operation_records SET kind='payout' WHERE tenant_id=$1 AND id=$2",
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
    await assertRejectedCode(queueQuery(
      `UPDATE bm.safe_drop_revisions SET amount_minor_units=1
        WHERE tenant_id=$1 AND operation_record_id=$2`,
      [target.tenantId, record.id]
    ), "42501");
    await assertRejectedCode(queueQuery(
      "DELETE FROM bm.safe_drop_revisions WHERE tenant_id=$1 AND operation_record_id=$2",
      [target.tenantId, record.id]
    ), "42501");
    await assertRejectedCode(queueQuery(
      `INSERT INTO bm.safe_drop_revisions
       SELECT * FROM bm.safe_drop_revisions
        WHERE tenant_id=$1 AND operation_record_id=$2`,
      [target.tenantId, record.id]
    ), "23505");
  });

  it("structurally enforces direct head lineage, record identity, version, and state", async () => {
    const target = await fixture("head-lineage");
    const first = await createSafeDrop(pool, createInput(target, {
      category: "Reg Safe", pncMachineId: null
    }));
    const secondRecord = await createSafeDrop(pool, createInput(target, {
      category: "Liquid Cash", pncMachineId: null
    }));
    const foreignTarget = await fixture("head-lineage-foreign");
    const foreignRecord = await createSafeDrop(pool, createInput(foreignTarget, {
      category: "Reg Safe", pncMachineId: null
    }));
    const current = await queueQuery<{ revision_id: string }>(
      `SELECT current_revision_id AS revision_id FROM bm.operation_records
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, first.id]
    );
    const other = await queueQuery<{ revision_id: string }>(
      `SELECT current_revision_id AS revision_id FROM bm.operation_records
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, secondRecord.id]
    );
    const crossTenant = await queueQuery<{ revision_id: string }>(
      `SELECT current_revision_id AS revision_id FROM bm.operation_records
        WHERE tenant_id=$1 AND id=$2`,
      [foreignTarget.tenantId, foreignRecord.id]
    );
    const revision1 = current.rows[0]?.revision_id;
    const foreignRevision = other.rows[0]?.revision_id;
    const crossTenantRevision = crossTenant.rows[0]?.revision_id;
    if (revision1 === undefined || foreignRevision === undefined || crossTenantRevision === undefined) {
      throw new Error("Head fixtures missing.");
    }
    const revision2 = await insertSuccessorRevision(target, first.id, 2, revision1);
    const revision3 = await insertSuccessorRevision(target, first.id, 3, revision2);
    await insertMatchingSafeDropSubtype(target, first.id, revision2);

    await assertRejectedCode(queueQuery(
      `UPDATE bm.operation_records
          SET current_revision_id=$3,current_version=3,current_state='active'
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, first.id, revision3]
    ), "40001");
    await assertRejectedCode(queueQuery(
      `UPDATE bm.operation_records
          SET current_revision_id=current_revision_id,current_version=2,current_state='active'
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, first.id]
    ), "40001");
    await assertRejectedCode(queueQuery(
      `UPDATE bm.operation_records
          SET current_revision_id=$3,current_version=2,current_state='cancelled'
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, first.id, revision2]
    ), "40001");
    await assertRejectedCode(queueQuery(
      `UPDATE bm.operation_records
          SET current_revision_id=$3,current_version=2,current_state='active'
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, first.id, foreignRevision]
    ), "40001");
    await assertRejectedCode(queueQuery(
      `UPDATE bm.operation_records
          SET current_revision_id=$3,current_version=2,current_state='active'
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, first.id, crossTenantRevision]
    ), "40001");
    await assertRejectedCode(insertSuccessorRevision(
      target, first.id, 2, revision1, "active", target.otherLocationId
    ), "40001");

    await queueQuery(
      `UPDATE bm.operation_records
          SET current_revision_id=$3,current_version=2,current_state='active'
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, first.id, revision2]
    );
    await assertRejectedCode(insertSuccessorRevision(
      target, first.id, 3, revision1
    ), "40001");
    await assertRejectedCode(queueQuery(
      `UPDATE bm.operation_records
          SET current_revision_id=$3,current_version=3,current_state='cancelled'
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, first.id, revision3]
    ), "40001");
    await insertMatchingSafeDropSubtype(target, first.id, revision3);
    await queueQuery(
      `UPDATE bm.operation_records
          SET current_revision_id=$3,current_version=3,current_state='active'
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, first.id, revision3]
    );
    await assertRejectedCode(queueQuery(
      `UPDATE bm.operation_records
          SET current_revision_id=$3,current_version=2,current_state='active'
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, first.id, revision2]
    ), "40001");
    const finalHead = await queueQuery<{
      current_revision_id: string;
      current_version: number;
      current_state: string;
    }>(
      `SELECT current_revision_id,current_version,current_state
         FROM bm.operation_records WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, first.id]
    );
    expect(finalHead.rows[0]).toEqual({
      current_revision_id: revision3,
      current_version: 3,
      current_state: "active"
    });
  });

  it("uses the current-head and future PNC interval indexes for their intended shapes", async () => {
    const target = await fixture("query-plans");
    const machineB = randomUUID();
    const created = await createSafeDrop(pool, createInput(target, {
      occurredAt: "2026-09-17T10:00:00-04:00",
      amount: { currency: "USD", minorUnits: "10" }
    }));
    const cancelledA = await createSafeDrop(pool, createInput(target, {
      occurredAt: "2026-09-17T10:30:00-04:00",
      amount: { currency: "USD", minorUnits: "11" }
    }));
    await cancelAsFixture(target, cancelledA.id);
    const historicalB = await createSafeDrop(pool, createInput(target, {
      occurredAt: "2026-09-17T10:15:00-04:00",
      amount: { currency: "USD", minorUnits: "20" },
      category: "Reg Safe", pncMachineId: null
    }));
    // Internal legacy multi-machine history remains an index/isolation proof.
    // D-41 disallows new employee drops with two eligible safes; the existing
    // privileged fixture seeds historical B attribution without an employee selector.
    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      `INSERT INTO bm.pnc_machines(tenant_id,id,location_id,label,active_from)
       VALUES ($1,$2,$3,'Synthetic historical machine B','2020-01-01T00:00:00Z')`,
      [target.tenantId, machineB, target.locationId]
    ));
    await commitRawSuccessor(target,historicalB.id,
      rawPncSubtype(await readMachineSnapshot(target,machineB),"2026-09-17T10:15:00-04:00"),undefined,20);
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
    await seedRepresentativePlanRows(target, created.id);
    const client = await inspector.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "ANALYZE bm.operation_records,bm.operation_record_revisions,bm.safe_drop_revisions"
      );
      await client.query("SET LOCAL ROLE bm_queue_executor");
      const plannerDefaults = await client.query<{ enable_seqscan: string; enable_sort: string }>(
        "SELECT current_setting('enable_seqscan') AS enable_seqscan,current_setting('enable_sort') AS enable_sort"
      );
      const lookupPlan = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN (COSTS OFF)
         SELECT current_revision_id FROM bm.operation_records
          WHERE tenant_id=$1 AND location_id=$2 AND id=$3`,
        [target.tenantId, target.locationId, created.id]
      );
      const dayPagePlan = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN (COSTS OFF)
         WITH global_heads AS MATERIALIZED (
           SELECT DISTINCT ON (operation_record_id)
                  operation_record_id,id,version,state,business_day_id,occurred_at
             FROM bm.operation_record_revisions
            WHERE tenant_id=$1 AND location_id=$2
              AND saved_at <= statement_timestamp()
            ORDER BY operation_record_id,version DESC,id DESC
         )
         SELECT operation_record_id,id,version,state,occurred_at
           FROM global_heads
          WHERE business_day_id=$3 AND state='active'
          ORDER BY occurred_at,operation_record_id
          LIMIT 101`,
        [target.tenantId, target.locationId, businessDayId]
      );
      const totalsPlan = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN (COSTS OFF)
         WITH global_heads AS MATERIALIZED (
           SELECT DISTINCT ON (revision.operation_record_id)
                  revision.operation_record_id,revision.id,revision.state,
                  revision.business_day_id
             FROM bm.operation_record_revisions AS revision
             WHERE revision.tenant_id=$1 AND revision.location_id=$2
               AND revision.saved_at <= statement_timestamp()
             ORDER BY revision.operation_record_id,revision.version DESC,revision.id DESC
         )
         SELECT sum(safe_drop.amount_minor_units)
           FROM global_heads JOIN bm.safe_drop_revisions AS safe_drop
             ON safe_drop.tenant_id=$1 AND safe_drop.operation_revision_id=global_heads.id
          WHERE global_heads.business_day_id=$3 AND global_heads.state='active'`,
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
      expect(plannerDefaults.rows[0]).toEqual({ enable_seqscan: "on", enable_sort: "on" });
      expect(lookupPlan.rows.map((row) => row["QUERY PLAN"]).join("\n"))
        .toMatch(/Index (?:Only )?Scan using operation_records_/u);
      const dayPlanText = dayPagePlan.rows.map((row) => row["QUERY PLAN"]).join("\n");
      const totalsPlanText = totalsPlan.rows.map((row) => row["QUERY PLAN"]).join("\n");
      expect(dayPlanText).toContain("CTE global_heads");
      expect(dayPlanText).toMatch(
        /operation_revisions_visible_head_idx|(?:Seq|Bitmap Heap) Scan on operation_record_revisions/u
      );
      expect(dayPlanText.indexOf("saved_at <= statement_timestamp()"))
        .toBeLessThan(dayPlanText.indexOf("business_day_id"));
      expect(totalsPlanText).toContain("CTE global_heads");
      expect(totalsPlanText).toMatch(
        /operation_revisions_visible_head_idx|(?:Seq|Bitmap Heap) Scan on operation_record_revisions/u
      );
      expect(totalsPlanText.indexOf("saved_at <= statement_timestamp()"))
        .toBeLessThan(totalsPlanText.indexOf("business_day_id"));
      expect(pncPlan.rows.map((row) => row["QUERY PLAN"]).join("\n"))
        // BM-019 adds the covering interval index; either preserves the same
        // tenant/location/machine/time index access without planner overrides.
        .toMatch(/safe_drop_pnc_window_idx|pnc_drop_interval/u);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });
});
