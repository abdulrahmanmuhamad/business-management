import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  approveOrExtendSupportGrant,
  assignLocation,
  createDatabasePool,
  createPayout,
  createPermanentVendor,
  cancelPayout,
  correctPayout,
  createScheduleVersion,
  createTenantFoundation,
  createTemporaryCoverageGrantForSubject,
  delegatePermission,
  getPayout,
  listPayoutRevisions,
  listPayouts,
  OperationsConflictError,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  requestSupportGrant,
  revokePermission,
  revokeSupportGrant,
  revokeTemporaryCoverageGrantForSubject,
  withApplicationTransaction,
  withTenantTransaction,
  type CreatePayoutInput
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const migrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (testDatabaseUrl === undefined || migrationDatabaseUrl === undefined) {
  throw new Error("MG-04 payout tests require isolated test database URLs.");
}
const pool = createDatabasePool(testDatabaseUrl);
const inspector = createDatabasePool(migrationDatabaseUrl);

interface Actor {
  readonly userId: string;
  readonly membershipId: string;
  readonly sessionId: string;
  readonly employeeLocationIds: readonly string[];
}

interface Fixture {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly locationA: string;
  readonly locationB: string;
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
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,
        selected_tenant_id,selected_support_grant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours',$4,
             statement_timestamp(),$5,$6)`,
    [id, userId, randomUUID().replaceAll("-", ""), authMethod, tenantId, supportGrantId]
  );
  return id;
}

async function fixture(label: string, timezone = "America/New_York"): Promise<Fixture> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationA = randomUUID();
  const locationB = randomUUID();
  await createTenantFoundation(pool, {
    tenantId,
    legalEntityId,
    locationId: locationA,
    tenantName: `Synthetic ${label} tenant`,
    legalEntityName: `Synthetic ${label} entity`,
    locationName: `Synthetic ${label} gas`,
    locationType: "gas_station",
    timezone,
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  await inspector.query(
    `INSERT INTO bm.locations
       (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
        currency_precision,pnc_window_cutoff,business_day_cutoff)
     VALUES ($1,$2,$3,$4,'restaurant',$5,'USD',2,'22:00','04:00')`,
    [tenantId, locationB, legalEntityId, `Synthetic ${label} restaurant`, timezone]
  );
  const userId = await identity(`${label}-owner`);
  const membershipId = await provisionTenantPrimaryOwner(pool, tenantId, userId);
  return {
    tenantId,
    legalEntityId,
    locationA,
    locationB,
    owner: {
      userId,
      membershipId,
      sessionId: await session(userId, tenantId),
      employeeLocationIds: []
    }
  };
}

async function actorAt(
  target: Fixture,
  role: "manager" | "employee",
  locations: readonly string[]
): Promise<Actor> {
  const userId = await identity(`payout-${role}`);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role,
    idempotencyKey: randomUUID()
  });
  // Fixed historical activation keeps payout occurrence tests independent of wall-clock test time.
  await inspector.query(
    `UPDATE bm.tenant_memberships
        SET activated_at='2020-01-01T00:00:00Z', updated_at=statement_timestamp()
      WHERE tenant_id=$1 AND id=$2`,
    [target.tenantId, membershipId]
  );
  const employeeLocationIds: string[] = [];
  for (const locationId of locations) {
    employeeLocationIds.push(await assignLocation(pool, {
      tenantId: target.tenantId,
      actorUserId: target.owner.userId,
      membershipId,
      locationId,
      role,
      activeFrom: "2020-01-01",
      idempotencyKey: randomUUID()
    }));
  }
  return {
    userId,
    membershipId,
    sessionId: await session(userId, target.tenantId),
    employeeLocationIds
  };
}

async function grant(
  target: Fixture,
  actor: Actor,
  locationId: string,
  feature: "operations" | "payroll" | "schedules" | "evidence",
  actions: readonly ("view" | "create" | "edit" | "cancel" | "manage_settings")[],
  fields: readonly string[]
): Promise<string> {
  return delegatePermission(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectMembershipId: actor.membershipId,
    grant: { locationId, feature, actions, fields, canDelegate: false },
    idempotencyKey: randomUUID()
  });
}

async function queueQuery(statement: string, values: readonly unknown[] = []): Promise<void> {
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query(statement, [...values]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function cleanEvidence(
  target: Fixture,
  locationId: string,
  sensitivity: "operational" | "payroll" | "mixed" = "operational",
  purpose: "entry_attachment" | "pos_report" | "pnc_report" = "entry_attachment"
): Promise<string> {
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
        VALUES ($1,$2,$3,$4,'manual_upload',$5,'clean',1,$6)`,
      [target.tenantId, evidenceId, locationId, purpose, sensitivity, target.owner.userId]
    );
    await client.query(
      `INSERT INTO bm.evidence_object_versions
         (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,
          checksum_sha256,storage_provider,storage_key,created_by_actor_id)
       VALUES ($1,$2,1,'payout.pdf','application/pdf',32,$3,'local_private',$4,$5)`,
      [target.tenantId, evidenceId, "b".repeat(64),
        `tenants/${target.tenantId}/evidence/${evidenceId}/versions/1/original`,
        target.owner.userId]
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

async function advanceCleanEvidenceVersion(target: Fixture, evidenceId: string): Promise<void> {
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query("SET CONSTRAINTS ALL DEFERRED");
    await client.query(
      `INSERT INTO bm.evidence_object_versions
         (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,
          checksum_sha256,storage_provider,storage_key,created_by_actor_id)
       VALUES ($1,$2,2,'payout-v2.pdf','application/pdf',48,$3,'local_private',$4,$5)`,
      [target.tenantId, evidenceId, "c".repeat(64),
        `tenants/${target.tenantId}/evidence/${evidenceId}/versions/2/original`,
        target.owner.userId]
    );
    await client.query(
      `UPDATE bm.evidence_objects
          SET current_object_version=2,version=version+1
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, evidenceId]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function rejectionShape(promise: Promise<unknown>): Promise<{
  readonly code: string | undefined;
  readonly message: string;
}> {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const code = (error as Error & { readonly code?: unknown }).code;
    return { code: typeof code === "string" ? code : undefined, message: error.message };
  }
  throw new Error("Expected command rejection.");
}

function isoDatePlusDays(value: string, days: number): string {
  const date = new Date(`${value}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function assertNoNestedKeyOrValue(value: unknown, forbiddenKey: string, forbiddenValue: string): void {
  const visit = (candidate: unknown): void => {
    if (typeof candidate === "string") {
      expect(candidate).not.toBe(forbiddenValue);
      return;
    }
    if (candidate === null || typeof candidate !== "object") return;
    if (Array.isArray(candidate)) {
      candidate.forEach(visit);
      return;
    }
    for (const [key, nested] of Object.entries(candidate as Record<string, unknown>)) {
      expect(key).not.toBe(forbiddenKey);
      visit(nested);
    }
  };
  visit(value);
}

async function currentBusinessDate(target: Fixture): Promise<string> {
  const result = await inspector.query<{ business_date: string }>(
    `SELECT to_char(derived.business_date,'YYYY-MM-DD') AS business_date
       FROM bm.operations_business_day_for_instant($1,$2,statement_timestamp(),false) AS derived`,
    [target.tenantId, target.locationA]
  );
  const value = result.rows[0]?.business_date;
  if (value === undefined) throw new Error("Current business-date fixture missing.");
  return value;
}

async function rawPayrollGrant(
  target: Fixture,
  actor: Actor,
  locationId: string
): Promise<string> {
  const grantId = randomUUID();
  await withTenantTransaction(pool, target.tenantId, (client) => client.query(
    `INSERT INTO bm.permission_grants
       (tenant_id,id,membership_id,location_id,feature,actions,fields,
        can_delegate,granted_by_membership_id,grant_source)
       VALUES ($1,$2,$3,$4,'payroll',ARRAY['view'],ARRAY['*'],
             false,$5,'owner_delegation')`,
    [target.tenantId, grantId, actor.membershipId, locationId,
      target.owner.membershipId]
  ));
  return grantId;
}

async function supportGrant(
  target: Fixture,
  input: {
    readonly mode: "READ_ONLY" | "FULL";
    readonly locationIds: readonly string[];
    readonly actions: readonly ("view" | "create" | "cancel" | "settings")[];
    readonly fields?: readonly string[];
    readonly recordTypes?: readonly ("operations" | "payroll" | "evidence")[];
    readonly windowMilliseconds?: number;
  }
): Promise<{
  readonly administratorId: string;
  readonly sessionId: string;
  readonly grantId: string;
  readonly grantVersion: number;
}> {
  const administratorId = await identity(`payout-${input.mode.toLowerCase()}-support`);
  await pool.query(
    "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)",
    [administratorId]
  );
  const requestSession = await session(administratorId, null, null, "email_otp");
  const startsAt = new Date(Date.now() - 60_000).toISOString();
  const endsAt = new Date(Date.now() + (input.windowMilliseconds ?? 30 * 60_000)).toISOString();
  const fields = input.fields ?? ["operations.*"];
  const recordTypes = input.recordTypes ?? ["operations"];
  const requested = await requestSupportGrant(pool, {
    sessionId: requestSession,
    administratorId,
    locationIds: input.locationIds,
    actions: input.actions,
    fields,
    startsAt,
    endsAt,
    mode: input.mode,
    recordTypes,
    idempotencyKey: randomUUID()
  });
  const approved = await approveOrExtendSupportGrant(pool, {
    sessionId: target.owner.sessionId,
    grantId: requested.id,
    expectedVersion: requested.version,
    startsAt,
    endsAt,
    actions: input.actions,
    fields,
    mode: input.mode,
    recordTypes,
    idempotencyKey: randomUUID()
  });
  return {
    administratorId,
    grantId: approved.id,
    grantVersion: approved.version,
    sessionId: await session(administratorId, target.tenantId, approved.id, "email_otp")
  };
}

async function advancePayoutHead(
  target: Fixture,
  recordId: string,
  occurredAt: string
): Promise<string> {
  const revisionId = randomUUID();
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_queue_executor");
    await client.query("SET CONSTRAINTS ALL DEFERRED");
    const day = await client.query<{ id: string }>(
      `SELECT id FROM bm.operations_business_day_for_instant(
         $1,$2,$3::timestamptz,true
       )`,
      [target.tenantId, target.locationA, occurredAt]
    );
    const businessDayId = day.rows[0]?.id;
    if (businessDayId === undefined) throw new Error("Business-day fixture missing.");
    await client.query(
      `INSERT INTO bm.operation_record_revisions
         (tenant_id,id,location_id,operation_record_id,version,
          predecessor_revision_id,actor_user_id,actor_kind,support_grant_id,
          saved_at,state,change,business_day_id,occurred_at,
          source_utc_offset_minutes,employee_location_assignment_id,
          permission_grant_id,permission_grant_version,work_authority_kind,
          work_authority_id,work_authority_version,asserted_shift_assignment_id,
          command_id,notes)
       SELECT revision.tenant_id,$3,revision.location_id,revision.operation_record_id,2,
              revision.id,revision.actor_user_id,revision.actor_kind,revision.support_grant_id,
              statement_timestamp(),'active','corrected',$4,$5::timestamptz,-240,
              revision.employee_location_assignment_id,revision.permission_grant_id,
              revision.permission_grant_version,revision.work_authority_kind,
              revision.work_authority_id,revision.work_authority_version,
              revision.asserted_shift_assignment_id,$6,'Synthetic current-head correction'
         FROM bm.operation_records AS record
         JOIN bm.operation_record_revisions AS revision
           ON revision.tenant_id=record.tenant_id
          AND revision.id=record.current_revision_id
        WHERE record.tenant_id=$1 AND record.id=$2`,
      [target.tenantId, recordId, revisionId, businessDayId, occurredAt, randomUUID()]
    );
    await client.query(
      `INSERT INTO bm.payout_revisions
         (tenant_id,operation_revision_id,operation_record_id,location_id,
          business_day_id,occurred_at,method,purpose,amount_minor_units,currency,
          vendor_id,other_vendor_name_snapshot,invoice_number,check_number,pay_subject_id)
       SELECT payout.tenant_id,$3,payout.operation_record_id,payout.location_id,
              $4,$5::timestamptz,payout.method,payout.purpose,payout.amount_minor_units,
              payout.currency,payout.vendor_id,payout.other_vendor_name_snapshot,
              payout.invoice_number,payout.check_number,payout.pay_subject_id
         FROM bm.operation_records AS record
         JOIN bm.payout_revisions AS payout
           ON payout.tenant_id=record.tenant_id
          AND payout.operation_revision_id=record.current_revision_id
        WHERE record.tenant_id=$1 AND record.id=$2`,
      [target.tenantId, recordId, revisionId, businessDayId, occurredAt]
    );
    await client.query(
      `UPDATE bm.operation_records
          SET current_revision_id=$3,current_version=2,current_state='active',
              updated_at=statement_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, recordId, revisionId]
    );
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    await client.query("COMMIT");
    return revisionId;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function payoutInput(
  target: Fixture,
  overrides: Partial<CreatePayoutInput> = {}
): CreatePayoutInput {
  return {
    sessionId: target.owner.sessionId,
    locationId: target.locationA,
    occurredAt: "2026-09-17T12:00:00-04:00",
    shiftAssignmentId: null,
    method: "Cash",
    purpose: "Owner Expense",
    amount: { currency: "USD", minorUnits: "100" },
    idempotencyKey: randomUUID(),
    ...overrides
  };
}

beforeAll(async () => {
  const version = await inspector.query<{ server_version_num: number }>(
    "SELECT current_setting('server_version_num')::integer AS server_version_num"
  );
  expect(version.rows[0]?.server_version_num).toBe(180006);
});

afterAll(async () => {
  await pool.end();
  await inspector.end();
});

describe("MG-04 Payout Foundation persistence and policy", () => {
  it("lets only the owner change a location limit, with versioning, and the new limit is enforced", async () => {
    const target = await fixture("limit-editor");
    const manager = await actorAt(target, "manager", [target.locationA]);
    const call = <T extends object>(text: string, values: unknown[]) =>
      withApplicationTransaction(pool, (app) => app.query<T>(text, values));
    const read = async (sessionId: string) => (await call<{ result: { large_amount_minor_units: string; version: number; can_edit: boolean } }>(
      "SELECT bm.get_location_amount_limit($1,$2) AS result", [sessionId, target.locationA])).rows[0]?.result;
    expect(await read(manager.sessionId)).toMatchObject({ large_amount_minor_units: "200000", version: 0, can_edit: false });
    await expect(call("SELECT bm.set_location_amount_limit($1,$2,50000,0)", [manager.sessionId, target.locationA]))
      .rejects.toMatchObject({ code: "42501" });
    await call("SELECT bm.set_location_amount_limit($1,$2,50000,0)", [target.owner.sessionId, target.locationA]);
    expect(await read(target.owner.sessionId)).toMatchObject({ large_amount_minor_units: "50000", version: 1, can_edit: true });
    await expect(call("SELECT bm.set_location_amount_limit($1,$2,60000,0)", [target.owner.sessionId, target.locationA]))
      .rejects.toMatchObject({ code: "BM409" });
    await expect(call("SELECT bm.set_location_amount_limit($1,$2,50,1)", [target.owner.sessionId, target.locationA]))
      .rejects.toMatchObject({ code: "BM422" });
    await expect(createPayout(pool, payoutInput(target, {
      amount: { currency: "USD", minorUnits: "50001" }, enforceLargeAmountCap: true
    }))).rejects.toMatchObject({ constraint: "large_amount_confirmation_required" });
    await expect(createPayout(pool, payoutInput(target, {
      amount: { currency: "USD", minorUnits: "50000" }, enforceLargeAmountCap: true
    }))).resolves.toMatchObject({ projection: "authorized" });
  });

  it("queues non-owner work for the primary owner, who confirms it once", async () => {
    const target = await fixture("owner-queue");
    const manager = await actorAt(target, "manager", [target.locationA]);
    const queued = randomUUID(), ownerOwn = randomUUID();
    const client = await inspector.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE bm_queue_executor");
      await client.query("SELECT set_config('app.actor_id',$1,true)", [manager.userId]);
      await client.query(
        "SELECT bm.record_owner_confirmation($1,$2,'payroll_payout','payout',$3,NULL,false)",
        [target.tenantId, target.locationA, queued]);
      await client.query("SELECT set_config('app.actor_id',$1,true)", [target.owner.userId]);
      await client.query(
        "SELECT bm.record_owner_confirmation($1,$2,'payroll_payout','payout',$3,NULL,false)",
        [target.tenantId, target.locationA, ownerOwn]);
      // A self-only kind is not queued when someone else's subject is acted on.
      await client.query("SELECT set_config('app.actor_id',$1,true)", [manager.userId]);
      await client.query(
        "SELECT bm.record_owner_confirmation($1,$2,'own_pay_rate','employee_rate',$3,$4,true)",
        [target.tenantId, target.locationA, randomUUID(), target.owner.membershipId]);
      await client.query("COMMIT");
    } finally { client.release(); }
    const rows = await inspector.query<{ target_id: string }>(
      "SELECT target_id FROM bm.owner_confirmations WHERE tenant_id=$1", [target.tenantId]);
    // The owner (only) also gets an in-app inbox notice for the queued item.
    const notices = await inspector.query<{ recipient_id: string; kind: string }>(
      "SELECT recipient_id, kind FROM bm.notification_inbox WHERE tenant_id=$1 AND kind='owner_confirmation'", [target.tenantId]);
    expect(notices.rows).toEqual([{ recipient_id: target.owner.membershipId, kind: "owner_confirmation" }]);
    expect(rows.rows.map((row) => row.target_id)).toEqual([queued]);
    const appQuery = <T extends object>(text: string, values: unknown[]) =>
      withApplicationTransaction(pool, (app) => app.query<T>(text, values));
    const asApp = await appQuery<{ result: { id: string }[] }>(
      "SELECT bm.list_owner_confirmations($1,50) AS result", [target.owner.sessionId]);
    expect(asApp.rows[0]?.result).toHaveLength(1);
    await expect(appQuery("SELECT bm.list_owner_confirmations($1,50)", [manager.sessionId]))
      .rejects.toMatchObject({ code: "42501" });
    const id = asApp.rows[0]?.result[0]?.id as string;
    await appQuery("SELECT bm.resolve_owner_confirmation($1,$2,'confirmed')", [target.owner.sessionId, id]);
    await expect(appQuery("SELECT bm.resolve_owner_confirmation($1,$2,'confirmed')",
      [target.owner.sessionId, id])).rejects.toMatchObject({ code: "BM404" });
  });

  it("refuses payouts above the $2,000 location cap unless a manager or owner confirms", async () => {
    const target = await fixture("large-cap");
    const at = (minorUnits: string, confirmed = false) => payoutInput(target, {
      amount: { currency: "USD", minorUnits }, enforceLargeAmountCap: true,
      ...(confirmed ? { largeAmountConfirmed: true } : {})
    });
    await expect(createPayout(pool, at("200000"))).resolves.toMatchObject({ projection: "authorized" });
    await expect(createPayout(pool, at("200001"))).rejects.toMatchObject({
      constraint: "large_amount_confirmation_required"
    });
    await expect(createPayout(pool, at("200001", true))).resolves.toMatchObject({ projection: "authorized" });
  });

  it("creates scoped permanent/Other vendors and exact Vendor payouts", async () => {
    const target = await fixture("vendor");
    const vendor = await createPermanentVendor(pool, {
      sessionId: target.owner.sessionId,
      name: "  Synthetic Supplier  ",
      locationIds: [target.locationA, target.locationB],
      idempotencyKey: randomUUID()
    });
    expect(vendor).toMatchObject({
      name: "Synthetic Supplier",
      locationBindings: [target.locationA, target.locationB].sort()
        .map((locationId) => ({ locationId })),
      version: 1
    });

    const evidenceId = await cleanEvidence(target, target.locationA);
    const cash = await createPayout(pool, payoutInput(target, {
      purpose: "Vendor",
      vendor: { kind: "permanent", vendorId: vendor.id },
      invoiceNumber: "INV-42",
      amount: { currency: "USD", minorUnits: "9223372036854775807" },
      evidenceIds: [evidenceId, evidenceId]
    }));
    expect(cash).toMatchObject({
      projection: "authorized",
      purpose: "Vendor",
      method: "Cash",
      amount: { currency: "USD", minorUnits: "9223372036854775807" },
      vendor: { vendorId: vendor.id },
      invoiceNumber: "INV-42",
      evidenceIds: [evidenceId]
    });
    await expect(createPayout(pool, payoutInput(target, {
      purpose: "Owner Expense",
      amount: { currency: "USD", minorUnits: "9223372036854775807" },
      evidenceIds: []
    }))).resolves.toMatchObject({
      projection: "authorized",
      amount: { currency: "USD", minorUnits: "9223372036854775807" },
      evidenceIds: []
    });
    const beforeOther = await inspector.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM bm.permanent_vendors WHERE tenant_id=$1",
      [target.tenantId]
    );
    const check = await createPayout(pool, payoutInput(target, {
      method: "Check",
      purpose: "Vendor",
      vendor: { kind: "other", otherName: "One-time Repair" },
      invoiceNumber: "INV-42",
      amount: { currency: "USD", minorUnits: "25" }
    }));
    expect(check).toMatchObject({
      projection: "authorized", method: "Check",
      vendor: { otherName: "One-time Repair" }, invoiceNumber: "INV-42"
    });
    await expect(createPayout(pool, payoutInput(target, {
      locationId: target.locationB,
      purpose: "Vendor",
      vendor: { kind: "permanent", vendorId: vendor.id },
      invoiceNumber: "REST-1"
    }))).resolves.toMatchObject({
      projection: "authorized",
      locationId: target.locationB,
      vendor: { vendorId: vendor.id }
    });
    const afterOther = await inspector.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM bm.permanent_vendors WHERE tenant_id=$1",
      [target.tenantId]
    );
    expect(afterOther.rows[0]?.count).toBe(beforeOther.rows[0]?.count);
    expect(cash.economicEventId).not.toBe(check.economicEventId);
    const links = await inspector.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM bm.operation_revision_evidence
       WHERE tenant_id=$1 AND operation_revision_id=(
         SELECT current_revision_id FROM bm.operation_records WHERE tenant_id=$1 AND id=$2
       )`,
      [target.tenantId, cash.id]
    );
    expect(links.rows[0]?.count).toBe("1");
  });

  it("authorizes every exact evidence version without disclosing inaccessible IDs", async () => {
    const target = await fixture("evidence-authority");
    const foreign = await fixture("evidence-foreign");
    const manager = await actorAt(target, "manager", [target.locationA, target.locationB]);
    await grant(target, manager, target.locationA, "operations", ["create"], ["operations.*"]);
    const operational = await cleanEvidence(target, target.locationA, "operational");
    const payroll = await cleanEvidence(target, target.locationA, "payroll");
    const mixed = await cleanEvidence(target, target.locationA, "mixed");
    const wrongLocation = await cleanEvidence(target, target.locationB, "operational");
    const wrongPurpose = await cleanEvidence(
      target, target.locationA, "operational", "pos_report"
    );
    const foreignEvidence = await cleanEvidence(foreign, foreign.locationA, "operational");
    const randomEvidence = randomUUID();
    const denied = await rejectionShape(createPayout(pool, payoutInput(target, {
      sessionId: manager.sessionId, evidenceIds: [randomEvidence]
    })));
    expect(denied).toEqual({
      code: "BM404",
      message: "evidence is unavailable for this operation"
    });

    for (let repetition = 0; repetition < 10; repetition += 1) {
      for (const evidenceId of [operational, payroll, mixed]) {
        await expect(rejectionShape(createPayout(pool, payoutInput(target, {
          sessionId: manager.sessionId,
          evidenceIds: [evidenceId]
        })))).resolves.toEqual(denied);
      }
    }
    for (const evidenceId of [wrongLocation, wrongPurpose, foreignEvidence, randomEvidence]) {
      await expect(rejectionShape(createPayout(pool, payoutInput(target, {
        sessionId: manager.sessionId,
        evidenceIds: [evidenceId]
      })))).resolves.toEqual(denied);
    }

    const evidenceGrantId = await grant(
      target, manager, target.locationA, "evidence", ["view"], ["evidence"]
    );
    for (const evidenceId of [wrongLocation, wrongPurpose, foreignEvidence, randomEvidence]) {
      await expect(rejectionShape(createPayout(pool, payoutInput(target, {
        sessionId: manager.sessionId,
        evidenceIds: [evidenceId]
      })))).resolves.toEqual(denied);
    }
    const frozenInput = payoutInput(target, {
      sessionId: manager.sessionId,
      evidenceIds: [operational]
    });
    const frozen = await createPayout(pool, frozenInput);
    await advanceCleanEvidenceVersion(target, operational);
    const afterAdvance = await createPayout(pool, payoutInput(target, {
      sessionId: manager.sessionId,
      evidenceIds: [operational]
    }));
    const versions = await inspector.query<{
      operation_record_id: string;
      evidence_object_version: number;
    }>(
      `SELECT revision.operation_record_id,link.evidence_object_version
         FROM bm.operation_revision_evidence AS link
         JOIN bm.operation_record_revisions AS revision
           ON revision.tenant_id=link.tenant_id
          AND revision.id=link.operation_revision_id
        WHERE link.tenant_id=$1 AND link.evidence_id=$2
        ORDER BY revision.operation_record_id`,
      [target.tenantId, operational]
    );
    expect(new Map(versions.rows.map((row) => [row.operation_record_id, row.evidence_object_version])))
      .toEqual(new Map([[frozen.id, 1], [afterAdvance.id, 2]]));

    for (const evidenceId of [payroll, mixed]) {
      await expect(rejectionShape(createPayout(pool, payoutInput(target, {
        sessionId: manager.sessionId,
        evidenceIds: [evidenceId]
      })))).resolves.toEqual(denied);
    }
    const payrollOnly = await actorAt(target, "manager", [target.locationA]);
    await grant(target, payrollOnly, target.locationA, "operations", ["create"], ["operations.*"]);
    await rawPayrollGrant(target, payrollOnly, target.locationA);
    for (const evidenceId of [payroll, mixed]) {
      await expect(rejectionShape(createPayout(pool, payoutInput(target, {
        sessionId: payrollOnly.sessionId,
        evidenceIds: [evidenceId]
      })))).resolves.toEqual(denied);
    }

    await rawPayrollGrant(target, manager, target.locationA);
    await expect(createPayout(pool, payoutInput(target, {
      sessionId: manager.sessionId,
      evidenceIds: [payroll]
    }))).resolves.toMatchObject({ evidenceIds: [payroll] });
    await expect(createPayout(pool, payoutInput(target, {
      sessionId: manager.sessionId,
      evidenceIds: [mixed]
    }))).resolves.toMatchObject({ evidenceIds: [mixed] });

    const evidenceReplayInput = payoutInput(target, {
      sessionId: manager.sessionId,
      evidenceIds: [operational]
    });
    const evidenceReplayCreated = await createPayout(pool, evidenceReplayInput);
    await revokePermission(pool, {
      tenantId: target.tenantId,
      actorUserId: target.owner.userId,
      grantId: evidenceGrantId,
      expectedVersion: 1,
      idempotencyKey: randomUUID()
    });
    await expect(rejectionShape(createPayout(pool, evidenceReplayInput))).resolves.toEqual(denied);

    const replayActor = await actorAt(target, "manager", [target.locationA]);
    await grant(target, replayActor, target.locationA, "operations", ["create"], ["operations.*"]);
    await grant(target, replayActor, target.locationA, "evidence", ["view"], ["evidence"]);
    const replayPayrollGrant = await rawPayrollGrant(target, replayActor, target.locationA);
    const payrollReplayInput = payoutInput(target, {
      sessionId: replayActor.sessionId,
      evidenceIds: [payroll]
    });
    const payrollReplayCreated = await createPayout(pool, payrollReplayInput);
    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      `UPDATE bm.permission_grants
          SET revoked_at=transaction_timestamp(),version=version+1
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, replayPayrollGrant]
    ));
    await expect(rejectionShape(createPayout(pool, payrollReplayInput))).resolves.toEqual(denied);
    const replayCounts = await inspector.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM bm.operation_records
        WHERE tenant_id=$1 AND id=ANY($2::uuid[])`,
      [target.tenantId, [evidenceReplayCreated.id, payrollReplayCreated.id]]
    );
    expect(replayCounts.rows[0]?.count).toBe("2");

    const noEvidenceSupport = await supportGrant(target, {
      mode: "FULL",
      locationIds: [target.locationA],
      actions: ["view", "create"],
      fields: ["operations.*"],
      recordTypes: ["operations"]
    });
    await expect(rejectionShape(createPayout(pool, payoutInput(target, {
      sessionId: noEvidenceSupport.sessionId,
      supportGrantId: noEvidenceSupport.grantId,
      evidenceIds: [operational]
    })))).resolves.toEqual(denied);

    const evidenceSupport = await supportGrant(target, {
      mode: "FULL",
      locationIds: [target.locationA],
      actions: ["view", "create"],
      fields: ["operations.*", "evidence"],
      recordTypes: ["operations", "evidence"]
    });
    const supportReplayInput = payoutInput(target, {
      sessionId: evidenceSupport.sessionId,
      supportGrantId: evidenceSupport.grantId,
      evidenceIds: [operational]
    });
    const supportCreated = await createPayout(pool, supportReplayInput);
    await revokeSupportGrant(pool, {
      sessionId: target.owner.sessionId,
      grantId: evidenceSupport.grantId,
      expectedVersion: evidenceSupport.grantVersion,
      notes: "Revoke synthetic evidence scope",
      idempotencyKey: randomUUID()
    });
    await expect(createPayout(pool, supportReplayInput)).rejects.toMatchObject({ code: "42501" });
    expect(await getPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: supportCreated.id
    })).toMatchObject({ id: supportCreated.id, evidenceIds: [operational] });

    const expiredEvidenceSupport = await supportGrant(target, {
      mode: "FULL",
      locationIds: [target.locationA],
      actions: ["view", "create"],
      fields: ["operations.*", "evidence"],
      recordTypes: ["operations", "evidence"],
      windowMilliseconds: 150
    });
    await delay(200);
    await expect(createPayout(pool, payoutInput(target, {
      sessionId: expiredEvidenceSupport.sessionId,
      supportGrantId: expiredEvidenceSupport.grantId,
      occurredAt: new Date().toISOString(),
      evidenceIds: [operational]
    }))).rejects.toMatchObject({ code: "42501" });
  });

  it("enforces default/explicit check policy and tenant/location references", async () => {
    const target = await fixture("policy");
    const foreign = await fixture("foreign");
    await expect(createPayout(pool, payoutInput(target, { method: "Check" }))).resolves
      .toMatchObject({ projection: "authorized" });
    await queueQuery(
      `INSERT INTO bm.location_payout_policies
         (tenant_id,location_id,check_number_required)
       VALUES ($1,$2,true)`,
      [target.tenantId, target.locationA]
    );
    await expect(createPayout(pool, payoutInput(target, { method: "Check" })))
      .rejects.toMatchObject({ code: "BM422" });
    await expect(createPayout(pool, payoutInput(target, {
      method: "Check", checkNumber: "CHECK-9"
    }))).resolves.toMatchObject({ checkNumber: "CHECK-9" });

    const foreignVendor = await createPermanentVendor(pool, {
      sessionId: foreign.owner.sessionId,
      name: "Foreign Vendor",
      locationIds: [foreign.locationA],
      idempotencyKey: randomUUID()
    });
    await expect(createPayout(pool, payoutInput(target, {
      purpose: "Vendor", method: "Check", checkNumber: "CHECK-10",
      vendor: { kind: "permanent", vendorId: foreignVendor.id },
      invoiceNumber: "INV-F"
    }))).rejects.toMatchObject({ code: "BM404" });
    const vendorB = await createPermanentVendor(pool, {
      sessionId: target.owner.sessionId,
      name: "B only",
      locationIds: [target.locationB],
      idempotencyKey: randomUUID()
    });
    await expect(createPayout(pool, payoutInput(target, {
      purpose: "Vendor", method: "Check", checkNumber: "CHECK-11",
      vendor: { kind: "permanent", vendorId: vendorB.id }, invoiceNumber: "INV-B"
    }))).rejects.toMatchObject({ code: "BM404" });
  });

  it("uses effective employee-location payroll identity and rejects expired assignments", async () => {
    const target = await fixture("subject");
    const subjectA = await actorAt(target, "employee", [target.locationA]);
    const subjectB = await actorAt(target, "employee", [target.locationB]);
    await withTenantTransaction(pool, target.tenantId, (client) => client.query(
      `UPDATE bm.employee_location_assignments
          SET status='inactive', active_until='2026-01-01', version=version+1
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, subjectA.employeeLocationIds[0]]
    ));
    await expect(createPayout(pool, payoutInput(target, {
      purpose: "Payroll",
      paySubjectId: subjectA.employeeLocationIds[0],
      amount: { currency: "USD", minorUnits: "5000" }
    }))).rejects.toMatchObject({ code: "BM404" });
    await expect(createPayout(pool, payoutInput(target, {
      purpose: "Payroll", paySubjectId: subjectB.employeeLocationIds[0]
    }))).rejects.toMatchObject({ code: "BM404" });
    const foreign = await fixture("foreign-subject");
    const foreignSubject = await actorAt(foreign, "employee", [foreign.locationA]);
    await expect(createPayout(pool, payoutInput(target, {
      purpose: "Payroll", paySubjectId: foreignSubject.employeeLocationIds[0]
    }))).rejects.toMatchObject({ code: "BM404" });
    await expect(createPayout(pool, payoutInput(target, {
      amount: { currency: "EUR", minorUnits: "100" }
    }))).rejects.toMatchObject({ code: "BM422" });
  });

  it("projects payroll full, restricted, and creator amount per location", async () => {
    const target = await fixture("privacy");
    const subjectA = await actorAt(target, "employee", [target.locationA]);
    const subjectB = await actorAt(target, "employee", [target.locationB]);
    const subjectBVariant = await actorAt(target, "employee", [target.locationB]);
    const evidenceB = await cleanEvidence(target, target.locationB, "payroll");
    const evidenceBVariant = await cleanEvidence(target, target.locationB, "mixed");
    const payrollA = await createPayout(pool, payoutInput(target, {
      purpose: "Payroll", paySubjectId: subjectA.employeeLocationIds[0],
      notes: "A private note", amount: { currency: "USD", minorUnits: "111" }
    }));
    const payrollB = await createPayout(pool, payoutInput(target, {
      locationId: target.locationB,
      purpose: "Payroll", paySubjectId: subjectB.employeeLocationIds[0],
      notes: "B private note", amount: { currency: "USD", minorUnits: "999" },
      evidenceIds: [evidenceB]
    }));
    const payrollBVariant = await createPayout(pool, payoutInput(target, {
      locationId: target.locationB,
      purpose: "Payroll", paySubjectId: subjectBVariant.employeeLocationIds[0],
      notes: "Different hidden note", amount: { currency: "USD", minorUnits: "54321" },
      evidenceIds: [evidenceBVariant]
    }));
    const manager = await actorAt(target, "manager", [target.locationA, target.locationB]);
    await grant(target, manager, target.locationA, "operations", ["view"], ["operations.*"]);
    await grant(target, manager, target.locationB, "operations", ["view"], ["operations.*"]);
    await rawPayrollGrant(target, manager, target.locationA);
    await expect(getPayout(pool, {
      sessionId: manager.sessionId, locationId: target.locationA, recordId: payrollA.id
    })).resolves.toMatchObject({
      projection: "authorized", amount: { minorUnits: "111" },
      paySubjectId: subjectA.employeeLocationIds[0], notes: "A private note"
    });
    const restricted = await getPayout(pool, {
      sessionId: manager.sessionId, locationId: target.locationB, recordId: payrollB.id
    });
    const restrictedVariant = await getPayout(pool, {
      sessionId: manager.sessionId,
      locationId: target.locationB,
      recordId: payrollBVariant.id
    });
    if (restricted === null || restrictedVariant === null) {
      throw new Error("Restricted payroll projection fixture missing.");
    }
    const restrictedKeys = [
      "businessDate", "id", "originalAuthorId", "projection", "purpose", "status", "version"
    ];
    expect(Object.keys(restricted).sort()).toEqual(restrictedKeys);
    expect(Object.keys(restrictedVariant).sort()).toEqual(restrictedKeys);
    const expectedRestricted = {
      id: payrollB.id,
      version: 1,
      originalAuthorId: target.owner.membershipId,
      businessDate: "2026-09-17",
      status: "active",
      purpose: "Payroll",
      projection: "restricted"
    } as const;
    expect(restricted).toEqual(expectedRestricted);
    expect(restrictedVariant).toEqual({
      ...expectedRestricted,
      id: payrollBVariant.id
    });
    const { id: restrictedId, ...restrictedVisible } = restricted;
    const { id: restrictedVariantId, ...restrictedVariantVisible } = restrictedVariant;
    expect(restrictedId).toBe(payrollB.id);
    expect(restrictedVariantId).toBe(payrollBVariant.id);
    expect(restrictedVariantVisible).toEqual(restrictedVisible);

    const creator = await actorAt(target, "manager", [target.locationB]);
    await grant(target, creator, target.locationB, "operations", ["view", "create"], ["operations.*"]);
    const own = await createPayout(pool, payoutInput(target, {
      sessionId: creator.sessionId,
      locationId: target.locationB,
      purpose: "Payroll",
      paySubjectId: subjectB.employeeLocationIds[0],
      notes: "must not return",
      amount: { currency: "USD", minorUnits: "777" }
    }));
    expect(own).toMatchObject({
      projection: "creator_amount", purpose: "Payroll",
      amount: { currency: "USD", minorUnits: "777" }
    });
    expect(own).not.toHaveProperty("paySubjectId");
    expect(own).not.toHaveProperty("notes");
    expect(own).not.toHaveProperty("evidenceIds");
    const genericEvidence = await inspector.query<{
      details: unknown; payload: unknown; event_type: string; schema_version: number;
    }>(
      `SELECT audit.details,outbox.payload,outbox.event_type,outbox.schema_version
         FROM bm.audit_events AS audit
         JOIN bm.outbox_events AS outbox
           ON outbox.tenant_id=audit.tenant_id
          AND outbox.aggregate_id=audit.record_id
        WHERE audit.tenant_id=$1 AND audit.record_id=$2`,
      [target.tenantId, payrollA.id]
    );
    expect(genericEvidence.rows[0]).toMatchObject({
      event_type: "operation.changed.v1", schema_version: 1
    });
    const details = genericEvidence.rows[0]?.details as Record<string, unknown>;
    const payload = genericEvidence.rows[0]?.payload as Record<string, unknown>;
    expect(Object.keys(details).sort()).toEqual([
      "actual_actor_id", "actor_kind", "business_date", "command_id",
      "idempotency_key_hash", "location_id", "original_author_id",
      "original_author_kind", "permission_grant_id", "permission_grant_version",
      "record_id", "revision_id", "shift_assignment_id", "support_grant_id",
      "tenant_id", "version", "work_authority_id", "work_authority_kind",
      "work_authority_version"
    ].sort());
    expect(Object.keys(payload).sort()).toEqual([
      "affected_periods", "change", "new_version", "previous_version", "record_id", "record_kind"
    ].sort());
    const affectedPeriods = payload.affected_periods as readonly Record<string, unknown>[];
    expect(affectedPeriods).toHaveLength(1);
    expect(Object.keys(affectedPeriods[0] ?? {}).sort()).toEqual([
      "business_date", "location_id", "pnc_machine_ids", "pnc_window_id"
    ].sort());
  });

  it("replays one effect, conflicts changed payload, and paginates without totals", async () => {
    const target = await fixture("replay");
    const key = randomUUID();
    const input = payoutInput(target, { idempotencyKey: key });
    const [first, second] = await Promise.all([
      createPayout(pool, input), createPayout(pool, input)
    ]);
    expect(second.id).toBe(first.id);
    expect(second.economicEventId).toBe(first.economicEventId);
    await expect(createPayout(pool, { ...input, notes: "changed" }))
      .rejects.toMatchObject({ code: "BM409", conflictKind: "IDEMPOTENCY_CONFLICT" });
    await createPayout(pool, payoutInput(target, {
      occurredAt: "2026-09-17T13:00:00-04:00"
    }));
    const page1 = await listPayouts(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      businessDate: "2026-09-17",
      limit: 1
    });
    expect(page1.items).toHaveLength(1);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextKey).not.toBeNull();
    expect(page1).not.toHaveProperty("totals");
    const page2 = await listPayouts(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      businessDate: "2026-09-17",
      limit: 1,
      continuation: {
        snapshotId: page1.snapshotId,
        asOf: page1.asOf,
        after: page1.nextKey ?? undefined
      }
    });
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.id).not.toBe(page1.items[0]?.id);
    const counts = await inspector.query<{
      records: string; economics: string; audits: string; events: string; business_days: string;
    }>(
      `SELECT
         (SELECT count(*)::text FROM bm.operation_records
           WHERE tenant_id=$1 AND kind='payout') AS records,
         (SELECT count(*)::text FROM bm.economic_events WHERE tenant_id=$1) AS economics,
         (SELECT count(*)::text FROM bm.audit_events
           WHERE tenant_id=$1 AND action='operations.payout.created') AS audits,
         (SELECT count(*)::text FROM bm.outbox_events
           WHERE tenant_id=$1 AND aggregate_type='payout') AS events,
         (SELECT count(DISTINCT revision.business_day_id)::text
            FROM bm.operation_record_revisions AS revision
            JOIN bm.operation_records AS record
              ON record.tenant_id=revision.tenant_id
             AND record.id=revision.operation_record_id
           WHERE record.tenant_id=$1 AND record.kind='payout') AS business_days`,
      [target.tenantId]
    );
    expect(counts.rows[0]).toEqual({
      records: "2", economics: "2", audits: "2", events: "2", business_days: "1"
    });
  });

  it("uses exact-location Operations authority and keeps shifts as optional attribution", async () => {
    const target = await fixture("work-authority", "UTC");
    const scheduled = await actorAt(target, "employee", [target.locationA]);
    const scheduledPermissionId = await grant(target, scheduled, target.locationA, "operations", ["create"], ["operations.*"]);
    await grant(target, scheduled, target.locationA, "schedules", ["create"], ["operations.*"]);
    const now = Math.floor(Date.now() / 1000) * 1000;
    const startsAt = new Date(now - 10 * 60_000);
    const endsAt = new Date(now + 10 * 60_000);
    const scheduledEmployeeLocationId = scheduled.employeeLocationIds[0];
    if (scheduledEmployeeLocationId === undefined) {
      throw new Error("Scheduled employee location missing.");
    }
    const draft = await createScheduleVersion(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      label: "Synthetic payout assignment",
      idempotencyKey: randomUUID()
    });
    const published = await publishScheduleVersion(pool, {
      sessionId: target.owner.sessionId,
      scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [{
        employeeLocationId: scheduledEmployeeLocationId,
        localDate: startsAt.toISOString().slice(0, 10),
        localStartAt: startsAt.toISOString().slice(0, 19),
        localEndAt: endsAt.toISOString().slice(0, 19),
        resolvedStartAt: startsAt.toISOString(),
        resolvedEndAt: endsAt.toISOString(),
        startUtcOffsetSeconds: 0,
        endUtcOffsetSeconds: 0,
        responsibilities: ["operations"],
        overlapApproved: false
      }],
      idempotencyKey: randomUUID()
    });
    const assignmentId = published.assignmentIds[0];
    if (assignmentId === undefined) throw new Error("Published payout assignment missing.");
    const created = await createPayout(pool, payoutInput(target, {
      sessionId: scheduled.sessionId,
      occurredAt: new Date(now).toISOString(),
      shiftAssignmentId: assignmentId
    }));
    const frozen = await inspector.query<{
      work_authority_kind: string;
      work_authority_id: string;
      asserted_shift_assignment_id: string | null;
      employee_location_assignment_id: string | null;
    }>(
      `SELECT work_authority_kind,work_authority_id,asserted_shift_assignment_id,
              employee_location_assignment_id
         FROM bm.operation_record_revisions
        WHERE tenant_id=$1 AND operation_record_id=$2`,
      [target.tenantId, created.id]
    );
    expect(frozen.rows[0]).toEqual({
      work_authority_kind: "operations_permission",
      work_authority_id: scheduledPermissionId,
      asserted_shift_assignment_id: assignmentId,
      employee_location_assignment_id: scheduledEmployeeLocationId
    });
    await expect(createPayout(pool, payoutInput(target, {
      sessionId: scheduled.sessionId,
      occurredAt: new Date(now).toISOString(),
      shiftAssignmentId: randomUUID()
    }))).rejects.toMatchObject({ code: "BM422" });

    const covered = await actorAt(target, "employee", [target.locationA]);
    const coveredPermissionId = await grant(target, covered, target.locationA, "operations", ["view", "create"], ["operations.*"]);
    await grant(target, covered, target.locationA, "schedules", ["create"], ["operations.*"]);
    const coverage = await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      subjectMembershipId: covered.membershipId,
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      actions: ["view", "create"],
      fields: ["operations.*"],
      reason: "Synthetic payout coverage",
      idempotencyKey: randomUUID()
    });
    const temporary = await createPayout(pool, payoutInput(target, {
      sessionId: covered.sessionId,
      occurredAt: new Date().toISOString()
    }));
    const temporaryAuthority = await inspector.query<{
      work_authority_kind: string; work_authority_id: string;
      asserted_shift_assignment_id: string | null;
    }>(
      `SELECT work_authority_kind,work_authority_id,asserted_shift_assignment_id
         FROM bm.operation_record_revisions
        WHERE tenant_id=$1 AND operation_record_id=$2`,
      [target.tenantId, temporary.id]
    );
    expect(temporaryAuthority.rows[0]).toEqual({
      work_authority_kind: "operations_permission",
      work_authority_id: coveredPermissionId,
      asserted_shift_assignment_id: null
    });
    const coveredEmployeeLocationId = covered.employeeLocationIds[0];
    if (coveredEmployeeLocationId === undefined) {
      throw new Error("Covered employee location missing.");
    }
    const hiddenPayroll = await createPayout(pool, payoutInput(target, {
      occurredAt: new Date().toISOString(),
      purpose: "Payroll",
      paySubjectId: coveredEmployeeLocationId,
      amount: { currency: "USD", minorUnits: "8765" },
      notes: "hidden from ordinary employee"
    }));
    const employeePage = await listPayouts(pool, {
      sessionId: covered.sessionId,
      locationId: target.locationA,
      businessDate: hiddenPayroll.businessDate
    });
    const hiddenItem = employeePage.items.find((item) => item.id === hiddenPayroll.id);
    expect(hiddenItem).toEqual({
      id: hiddenPayroll.id,
      version: 1,
      originalAuthorId: target.owner.membershipId,
      businessDate: hiddenPayroll.businessDate,
      status: "active",
      purpose: "Payroll",
      projection: "restricted"
    });
    expect(employeePage).not.toHaveProperty("totals");
    await revokeTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      temporaryCoverageGrantId: coverage.temporaryCoverageGrantId,
      expectedVersion: coverage.version,
      reason: "Synthetic payout coverage revoke",
      idempotencyKey: randomUUID()
    });
    await expect(createPayout(pool, payoutInput(target, {
      sessionId: covered.sessionId,
      occurredAt: new Date().toISOString()
    }))).resolves.toMatchObject({ originalAuthorId: covered.membershipId });
  });

  it("allows payout writes before and after a published shift when assignment permission remains active", async () => {
    const target = await fixture("grace-negative", "UTC");
    const before = await actorAt(target, "employee", [target.locationA]);
    const after = await actorAt(target, "employee", [target.locationA]);
    for (const actor of [before, after]) {
      await grant(target, actor, target.locationA, "operations", ["create"], ["operations.*"]);
      await grant(target, actor, target.locationA, "schedules", ["create"], ["operations.*"]);
    }
    const now = Math.floor(Date.now() / 1000) * 1000;
    const ranges = [
      [new Date(now + 15 * 60_000), new Date(now + 45 * 60_000)],
      [new Date(now - 45 * 60_000), new Date(now - 15 * 60_000)]
    ] as const;
    const draft = await createScheduleVersion(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      label: "Synthetic payout grace controls",
      idempotencyKey: randomUUID()
    });
    await publishScheduleVersion(pool, {
      sessionId: target.owner.sessionId,
      scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [before, after].map((actor, index) => {
        const employeeLocationId = actor.employeeLocationIds[0];
        const range = ranges[index];
        if (employeeLocationId === undefined || range === undefined) {
          throw new Error("Grace-control assignment fixture missing.");
        }
        return {
          employeeLocationId,
          localDate: range[0].toISOString().slice(0, 10),
          localStartAt: range[0].toISOString().slice(0, 19),
          localEndAt: range[1].toISOString().slice(0, 19),
          resolvedStartAt: range[0].toISOString(),
          resolvedEndAt: range[1].toISOString(),
          startUtcOffsetSeconds: 0,
          endUtcOffsetSeconds: 0,
          responsibilities: ["operations"],
          overlapApproved: false
        };
      }),
      idempotencyKey: randomUUID()
    });
    for (const actor of [before, after]) {
      await expect(createPayout(pool, payoutInput(target, {
        sessionId: actor.sessionId,
        occurredAt: new Date(now).toISOString()
      }))).resolves.toMatchObject({ originalAuthorId: actor.membershipId });
    }
  });

  it("requires explicit vendor settings authority for every selected location", async () => {
    const target = await fixture("vendor-authority");
    const manager = await actorAt(target, "manager", [target.locationA, target.locationB]);
    await grant(target, manager, target.locationA, "operations", ["create"], ["operations.*"]);
    await expect(createPermanentVendor(pool, {
      sessionId: manager.sessionId,
      name: "Denied without settings",
      locationIds: [target.locationA],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await grant(target, manager, target.locationA, "operations", ["manage_settings"], ["operations.vendors"]);
    await expect(createPermanentVendor(pool, {
      sessionId: manager.sessionId,
      name: "Denied partial scope",
      locationIds: [target.locationA, target.locationB],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await grant(target, manager, target.locationB, "operations", ["manage_settings"], ["operations.vendors"]);
    const key = randomUUID();
    const command = {
      sessionId: manager.sessionId,
      name: "Scoped Manager Vendor",
      locationIds: [target.locationB, target.locationA],
      idempotencyKey: key
    } as const;
    await expect(createPermanentVendor(pool, command))
      .rejects.toMatchObject({ code: "42501" });
    const ownerCommand = { ...command, sessionId: target.owner.sessionId };
    const created = await createPermanentVendor(pool, ownerCommand);
    expect(await createPermanentVendor(pool, ownerCommand)).toEqual(created);
    await expect(createPermanentVendor(pool, { ...ownerCommand, name: "Changed Vendor" }))
      .rejects.toMatchObject({ code: "BM409" });
    const employee = await actorAt(target, "employee", [target.locationA]);
    await expect(createPermanentVendor(pool, {
      sessionId: employee.sessionId,
      name: "Employee Vendor",
      locationIds: [target.locationA],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    const support = await supportGrant(target, {
      mode: "FULL",
      locationIds: [target.locationA],
      actions: ["settings"],
      fields: ["operations.vendors"]
    });
    await expect(createPermanentVendor(pool, {
      sessionId: support.sessionId,
      supportGrantId: support.grantId,
      name: "Support Scoped Vendor",
      locationIds: [target.locationA],
      idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ locationBindings: [{ locationId: target.locationA }] });
    await expect(createPermanentVendor(pool, {
      sessionId: support.sessionId,
      supportGrantId: support.grantId,
      name: "Support Out Of Scope",
      locationIds: [target.locationA, target.locationB],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
  });

  it("converges parallel vendor idempotency and atomically rejects changed payload", async () => {
    const target = await fixture("vendor-parallel");
    const convergedVendorIds: string[] = [];
    for (let round = 0; round < 20; round += 1) {
      const input = {
        sessionId: target.owner.sessionId,
        name: `Parallel Vendor ${round}`,
        locationIds: [target.locationB, target.locationA],
        idempotencyKey: randomUUID()
      } as const;
      const [first, second] = await Promise.all([
        createPermanentVendor(pool, input),
        createPermanentVendor(pool, input)
      ]);
      expect(second).toEqual(first);
      convergedVendorIds.push(first.id);
    }
    expect(new Set(convergedVendorIds).size).toBe(20);

    const changedKey = randomUUID();
    const changedInputs = [{
      sessionId: target.owner.sessionId,
      name: "Parallel Changed A",
      locationIds: [target.locationA],
      idempotencyKey: changedKey
    }, {
      sessionId: target.owner.sessionId,
      name: "Parallel Changed B",
      locationIds: [target.locationB],
      idempotencyKey: changedKey
    }] as const;
    const changedResults = await Promise.allSettled(changedInputs.map((input) =>
      createPermanentVendor(pool, input)
    ));
    const winners = changedResults.filter((result) => result.status === "fulfilled");
    const losers = changedResults.filter((result) => result.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const winner = winners[0];
    const loser = losers[0];
    if (winner?.status !== "fulfilled" || loser?.status !== "rejected") {
      throw new Error("Parallel changed-payload vendor result shape was invalid.");
    }
    expect(loser.reason).toMatchObject({ code: "BM409", conflictKind: "IDEMPOTENCY_CONFLICT" });
    const winningInput = changedInputs.find((input) => input.name === winner.value.name);
    if (winningInput === undefined) throw new Error("Parallel vendor winner was not recognized.");
    const persisted = await inspector.query<{
      name: string;
      location_ids: string[];
      vendor_count: string;
      link_count: string;
      completed_commands: string;
    }>(
      `SELECT vendor.name,
              ARRAY(SELECT link.location_id::text
                      FROM bm.permanent_vendor_locations AS link
                     WHERE link.tenant_id=vendor.tenant_id AND link.vendor_id=vendor.id
                     ORDER BY link.location_id) AS location_ids,
              (SELECT count(*)::text FROM bm.permanent_vendors
                WHERE tenant_id=$1) AS vendor_count,
              (SELECT count(*)::text FROM bm.permanent_vendor_locations
                WHERE tenant_id=$1) AS link_count,
              (SELECT count(*)::text FROM bm.idempotency_records
                WHERE tenant_id=$1 AND actor_id=$3
                  AND operation='operations.vendor.create' AND status='completed') AS completed_commands
         FROM bm.permanent_vendors AS vendor
        WHERE vendor.tenant_id=$1 AND vendor.id=$2`,
      [target.tenantId, winner.value.id, target.owner.userId]
    );
    expect(persisted.rows[0]).toEqual({
      name: winningInput.name,
      location_ids: [...winningInput.locationIds].sort(),
      vendor_count: "21",
      link_count: "41",
      completed_commands: "21"
    });
  });

  it("enforces support mode, location, expiry, revocation, and payroll scope", async () => {
    const target = await fixture("support-scope");
    const subject = await actorAt(target, "employee", [target.locationA]);
    const readOnly = await supportGrant(target, {
      mode: "READ_ONLY", locationIds: [target.locationA], actions: ["view"]
    });
    await expect(createPayout(pool, payoutInput(target, {
      sessionId: readOnly.sessionId,
      supportGrantId: readOnly.grantId
    }))).rejects.toMatchObject({ code: "42501" });

    const full = await supportGrant(target, {
      mode: "FULL", locationIds: [target.locationA], actions: ["view", "create"]
    });
    const supportInput = payoutInput(target, {
      sessionId: full.sessionId,
      supportGrantId: full.grantId
    });
    await expect(createPayout(pool, { ...supportInput, locationId: target.locationB }))
      .rejects.toMatchObject({ code: "42501" });
    const ordinary = await createPayout(pool, supportInput);
    expect(ordinary).toMatchObject({ projection: "authorized" });
    const privatePayout = await createPayout(pool, payoutInput(target, {
      sessionId: full.sessionId,
      supportGrantId: full.grantId,
      purpose: "Payroll",
      paySubjectId: subject.employeeLocationIds[0]
    }));
    expect(privatePayout).toEqual({
      id: privatePayout.id,
      version: 1,
      originalAuthorId: full.administratorId,
      businessDate: privatePayout.businessDate,
      status: "active",
      purpose: "Payroll",
      projection: "restricted"
    });
    expect(privatePayout).not.toHaveProperty("amount");

    const payroll = await supportGrant(target, {
      mode: "FULL",
      locationIds: [target.locationA],
      actions: ["view", "create"],
      fields: ["operations.*", "payroll.*"],
      recordTypes: ["operations", "payroll"]
    });
    await expect(getPayout(pool, {
      sessionId: payroll.sessionId,
      supportGrantId: payroll.grantId,
      locationId: target.locationA,
      recordId: privatePayout.id
    })).resolves.toMatchObject({
      projection: "authorized",
      amount: { minorUnits: "100" },
      paySubjectId: subject.employeeLocationIds[0]
    });
    await revokeSupportGrant(pool, {
      sessionId: target.owner.sessionId,
      grantId: full.grantId,
      expectedVersion: full.grantVersion,
      notes: "Synthetic payout support revoke",
      idempotencyKey: randomUUID()
    });
    await expect(createPayout(pool, supportInput)).rejects.toMatchObject({ code: "42501" });

    const expiring = await supportGrant(target, {
      mode: "FULL",
      locationIds: [target.locationA],
      actions: ["view", "create"],
      windowMilliseconds: 150
    });
    await delay(200);
    await expect(createPayout(pool, payoutInput(target, {
      sessionId: expiring.sessionId,
      supportGrantId: expiring.grantId,
      occurredAt: new Date().toISOString()
    }))).rejects.toMatchObject({ code: "42501" });
  });

  it("lists only the global current payout head for the selected business day", async () => {
    const target = await fixture("global-current");
    const created = await createPayout(pool, payoutInput(target));
    const revisionId = await advancePayoutHead(
      target,
      created.id,
      "2026-09-18T12:00:00-04:00"
    );
    const oldDay = await listPayouts(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      businessDate: "2026-09-17"
    });
    expect(oldDay.items).toEqual([]);
    const newDay = await listPayouts(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      businessDate: "2026-09-18"
    });
    expect(newDay.items).toHaveLength(1);
    expect(newDay.items[0]).toMatchObject({ id: created.id, version: 2, businessDate: "2026-09-18" });
    await expect(getPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id
    })).resolves.toMatchObject({ id: created.id, version: 2, businessDate: "2026-09-18" });
    const history = await inspector.query<{ version: number; id: string }>(
      `SELECT version,id FROM bm.operation_record_revisions
        WHERE tenant_id=$1 AND operation_record_id=$2 ORDER BY version`,
      [target.tenantId, created.id]
    );
    expect(history.rows).toEqual([
      { version: 1, id: expect.any(String) },
      { version: 2, id: revisionId }
    ]);
  });

  it("bounds employee direct GET by the current head day and current exact-location authority", async () => {
    const target = await fixture("employee-get-day", "UTC");
    const foreign = await fixture("employee-get-foreign", "UTC");
    const currentDate = await currentBusinessDate(target);
    const priorDate = isoDatePlusDays(currentDate, -1);
    const oldDate = isoDatePlusDays(currentDate, -2);
    const current = await createPayout(pool, payoutInput(target, {
      occurredAt: `${currentDate}T12:00:00.000Z`
    }));
    const prior = await createPayout(pool, payoutInput(target, {
      occurredAt: `${priorDate}T12:00:00.000Z`
    }));
    const old = await createPayout(pool, payoutInput(target, {
      occurredAt: `${oldDate}T12:00:00.000Z`
    }));
    const wrongLocation = await createPayout(pool, payoutInput(target, {
      locationId: target.locationB,
      occurredAt: `${currentDate}T12:00:00.000Z`
    }));
    const foreignRecord = await createPayout(pool, payoutInput(foreign, {
      occurredAt: `${currentDate}T12:00:00.000Z`
    }));

    const employee = await actorAt(target, "employee", [target.locationA]);
    await grant(target, employee, target.locationA, "operations", ["view"], ["operations.*"]);
    await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      subjectMembershipId: employee.membershipId,
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      actions: ["view"],
      fields: ["operations.*"],
      reason: "Synthetic direct GET coverage",
      idempotencyKey: randomUUID()
    });
    await expect(getPayout(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      recordId: current.id
    })).resolves.toMatchObject({ id: current.id, businessDate: currentDate });
    await expect(getPayout(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      recordId: prior.id
    })).resolves.toMatchObject({ id: prior.id, businessDate: priorDate });

    for (let repetition = 0; repetition < 10; repetition += 1) {
      expect(await getPayout(pool, {
        sessionId: employee.sessionId,
        locationId: target.locationA,
        recordId: old.id
      })).toBeNull();
      expect(await getPayout(pool, {
        sessionId: employee.sessionId,
        locationId: target.locationA,
        recordId: randomUUID()
      })).toBeNull();
    }
    for (const recordId of [wrongLocation.id, foreignRecord.id]) {
      expect(await getPayout(pool, {
        sessionId: employee.sessionId,
        locationId: target.locationA,
        recordId
      })).toBeNull();
    }

    const uncovered = await actorAt(target, "employee", [target.locationA]);
    await grant(target, uncovered, target.locationA, "operations", ["view"], ["operations.*"]);
    await expect(getPayout(pool, {
      sessionId: uncovered.sessionId,
      locationId: target.locationA,
      recordId: current.id
    })).resolves.toMatchObject({ id: current.id, businessDate: currentDate });

    const manager = await actorAt(target, "manager", [target.locationA]);
    await grant(target, manager, target.locationA, "operations", ["view"], ["operations.*"]);
    await expect(getPayout(pool, {
      sessionId: manager.sessionId,
      locationId: target.locationA,
      recordId: old.id
    })).resolves.toMatchObject({ id: old.id, businessDate: oldDate });
    await expect(getPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: old.id
    })).resolves.toMatchObject({ id: old.id, businessDate: oldDate });

    const support = await supportGrant(target, {
      mode: "READ_ONLY",
      locationIds: [target.locationA],
      actions: ["view"]
    });
    await expect(getPayout(pool, {
      sessionId: support.sessionId,
      supportGrantId: support.grantId,
      locationId: target.locationA,
      recordId: old.id
    })).resolves.toMatchObject({ id: old.id, businessDate: oldDate });
    const wrongScopeSupport = await supportGrant(target, {
      mode: "READ_ONLY",
      locationIds: [target.locationB],
      actions: ["view"]
    });
    expect(await getPayout(pool, {
      sessionId: wrongScopeSupport.sessionId,
      supportGrantId: wrongScopeSupport.grantId,
      locationId: target.locationA,
      recordId: old.id
    })).toBeNull();

    await advancePayoutHead(target, old.id, `${currentDate}T13:00:00.000Z`);
    await expect(getPayout(pool, {
      sessionId: employee.sessionId,
      locationId: target.locationA,
      recordId: old.id
    })).resolves.toMatchObject({
      id: old.id,
      version: 2,
      businessDate: currentDate
    });
  });

  it("does not disclose payout existence across tenant boundaries", async () => {
    const target = await fixture("tenant-hidden");
    const foreign = await fixture("tenant-outsider");
    const created = await createPayout(pool, payoutInput(target));
    await expect(getPayout(pool, {
      sessionId: foreign.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id
    })).resolves.toBeNull();
    await expect(listPayouts(pool, {
      sessionId: foreign.owner.sessionId,
      locationId: target.locationA,
      businessDate: "2026-09-17"
    })).rejects.toMatchObject({ code: "42501" });
    expect(await getPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: randomUUID()
    })).toBeNull();
  });

  it("rejects missing and mixed current-head subtype states at commit", async () => {
    const target = await fixture("subtype-completeness");
    const created = await createPayout(pool, payoutInput(target));
    const missingSubtypeClient = await inspector.connect();
    try {
      await missingSubtypeClient.query("BEGIN");
      await missingSubtypeClient.query("SET LOCAL ROLE bm_queue_executor");
      await missingSubtypeClient.query("SET CONSTRAINTS ALL DEFERRED");
      const revisionId = randomUUID();
      await missingSubtypeClient.query(
        `INSERT INTO bm.operation_record_revisions
           (tenant_id,id,location_id,operation_record_id,version,predecessor_revision_id,
            actor_user_id,actor_kind,support_grant_id,saved_at,state,change,business_day_id,
            occurred_at,source_utc_offset_minutes,employee_location_assignment_id,
            permission_grant_id,permission_grant_version,work_authority_kind,
            work_authority_id,work_authority_version,asserted_shift_assignment_id,command_id,notes)
         SELECT revision.tenant_id,$3,revision.location_id,revision.operation_record_id,2,revision.id,
                revision.actor_user_id,revision.actor_kind,revision.support_grant_id,
                statement_timestamp(),'active','corrected',revision.business_day_id,
                revision.occurred_at,revision.source_utc_offset_minutes,
                revision.employee_location_assignment_id,revision.permission_grant_id,
                revision.permission_grant_version,revision.work_authority_kind,
                revision.work_authority_id,revision.work_authority_version,
                revision.asserted_shift_assignment_id,$4,revision.notes
           FROM bm.operation_record_revisions AS revision
          WHERE revision.tenant_id=$1 AND revision.operation_record_id=$2 AND revision.version=1`,
        [target.tenantId, created.id, revisionId, randomUUID()]
      );
      await missingSubtypeClient.query(
        `UPDATE bm.operation_records
            SET current_revision_id=$3,current_version=2,updated_at=statement_timestamp()
          WHERE tenant_id=$1 AND id=$2`,
        [target.tenantId, created.id, revisionId]
      );
      await expect(missingSubtypeClient.query("SET CONSTRAINTS ALL IMMEDIATE"))
        .rejects.toMatchObject({ code: "23514" });
    } finally {
      await missingSubtypeClient.query("ROLLBACK").catch(() => undefined);
      missingSubtypeClient.release();
    }

    const mixedSubtypeClient = await inspector.connect();
    try {
      await mixedSubtypeClient.query("BEGIN");
      await mixedSubtypeClient.query("SET LOCAL ROLE bm_queue_executor");
      await mixedSubtypeClient.query("SET CONSTRAINTS ALL DEFERRED");
      await mixedSubtypeClient.query(
        `INSERT INTO bm.safe_drop_revisions
           (tenant_id,operation_revision_id,operation_record_id,location_id,business_day_id,
            category,amount_minor_units,currency,occurred_at)
         SELECT payout.tenant_id,payout.operation_revision_id,payout.operation_record_id,
                payout.location_id,payout.business_day_id,'Reg Safe',payout.amount_minor_units,
                payout.currency,payout.occurred_at
           FROM bm.payout_revisions AS payout
          WHERE payout.tenant_id=$1 AND payout.operation_record_id=$2`,
        [target.tenantId, created.id]
      );
      await expect(mixedSubtypeClient.query("SET CONSTRAINTS ALL IMMEDIATE"))
        .rejects.toMatchObject({ code: "23514" });
    } finally {
      await mixedSubtypeClient.query("ROLLBACK").catch(() => undefined);
      mixedSubtypeClient.release();
    }
  });

  it("uses payout current-head and day-page indexes at representative scale", async () => {
    const target = await fixture("plan-target");
    const decoy = await fixture("plan-decoy");
    await Promise.all(Array.from({ length: 12 }, (_, index) => createPayout(pool, payoutInput(target, {
      occurredAt: `2026-09-17T12:${String(index).padStart(2, "0")}:00-04:00`
    }))));
    await Promise.all(Array.from({ length: 240 }, (_, index) => createPayout(pool, payoutInput(decoy, {
      occurredAt: `2026-09-17T${String(5 + Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}:00-04:00`
    }))));
    await inspector.query("ANALYZE bm.operation_records");
    await inspector.query("ANALYZE bm.operation_record_revisions");
    await inspector.query("ANALYZE bm.payout_revisions");
    const day = await inspector.query<{ id: string }>(
      `SELECT id FROM bm.business_days
        WHERE tenant_id=$1 AND location_id=$2 AND business_date='2026-09-17'`,
      [target.tenantId, target.locationA]
    );
    const dayId = day.rows[0]?.id;
    if (dayId === undefined) throw new Error("Payout plan day fixture missing.");
    const heads = await inspector.query(
      `EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON)
       SELECT record.current_revision_id
         FROM bm.operation_records AS record
        WHERE record.tenant_id=$1 AND record.location_id=$2
          AND record.kind='payout' AND record.current_state='active'`,
      [target.tenantId, target.locationA]
    );
    const page = await inspector.query(
      `EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON)
       SELECT payout.operation_record_id,payout.operation_revision_id
         FROM bm.payout_revisions AS payout
        WHERE payout.tenant_id=$1 AND payout.location_id=$2
          AND payout.business_day_id=$3
        ORDER BY payout.occurred_at,payout.operation_record_id,payout.operation_revision_id
        LIMIT 51`,
      [target.tenantId, target.locationA, dayId]
    );
    const collectPlanNodes = (result: typeof heads): Record<string, unknown>[] => {
      const root = (result.rows[0] as Record<string, unknown> | undefined)?.["QUERY PLAN"];
      const document = Array.isArray(root) ? root[0] : undefined;
      const plan = document !== null && typeof document === "object"
        ? (document as Record<string, unknown>).Plan
        : undefined;
      const nodes: Record<string, unknown>[] = [];
      const visit = (candidate: unknown): void => {
        if (candidate === null || typeof candidate !== "object") return;
        const node = candidate as Record<string, unknown>;
        nodes.push(node);
        const children = node.Plans;
        if (Array.isArray(children)) children.forEach(visit);
      };
      visit(plan);
      return nodes;
    };
    const assertBoundedIndexedAccess = (
      nodes: readonly Record<string, unknown>[],
      relation: string
    ): void => {
      const relationNodes = nodes.filter((node) => node["Relation Name"] === relation);
      expect(relationNodes.length).toBeGreaterThan(0);
      expect(relationNodes.some((node) => node["Node Type"] === "Seq Scan")).toBe(false);
      expect(relationNodes.some((node) => [
        "Index Scan", "Index Only Scan", "Bitmap Heap Scan", "Bitmap Index Scan"
      ].includes(String(node["Node Type"])))).toBe(true);
      const examined = relationNodes.reduce((sum, node) =>
        sum + Number(node["Actual Rows"] ?? 0) + Number(node["Rows Removed by Filter"] ?? 0), 0);
      expect(examined).toBeLessThanOrEqual(64);
    };
    const headNodes = collectPlanNodes(heads);
    const pageNodes = collectPlanNodes(page);
    assertBoundedIndexedAccess(headNodes, "operation_records");
    assertBoundedIndexedAccess(pageNodes, "payout_revisions");
    expect(pageNodes.some((node) => node["Node Type"] === "Sort")).toBe(false);
  });

  it("keeps executor ownership, fixed search paths, RLS, and runtime ACLs", async () => {
    const catalog = await inspector.query<{
      forced_tables: number; app_table_privileges: number; worker_table_privileges: number;
      bad_function_owner: number; bad_search_path: number; public_execute: number;
    }>(
      `SELECT
        (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='bm' AND c.relname=ANY(ARRAY[
            'location_payout_policies','permanent_vendors','permanent_vendor_locations',
            'payout_revisions','payout_cancellations'
          ]) AND c.relrowsecurity AND c.relforcerowsecurity) AS forced_tables,
        (SELECT count(*)::int FROM information_schema.role_table_grants
          WHERE table_schema='bm' AND table_name=ANY(ARRAY[
            'location_payout_policies','permanent_vendors','permanent_vendor_locations',
            'payout_revisions','payout_cancellations'
          ]) AND grantee='bm_app') AS app_table_privileges,
        (SELECT count(*)::int FROM information_schema.role_table_grants
          WHERE table_schema='bm' AND table_name=ANY(ARRAY[
            'location_payout_policies','permanent_vendors','permanent_vendor_locations',
            'payout_revisions','payout_cancellations'
          ]) AND grantee='bm_worker') AS worker_table_privileges,
        (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='bm' AND p.proname=ANY(ARRAY[
            'create_payout','get_payout','list_payouts','create_permanent_vendor',
            'project_payout_revision','payout_payroll_private_authorized',
            'correct_payout','cancel_payout','list_payout_revisions'
          ]) AND p.proowner <> 'bm_queue_executor'::regrole) AS bad_function_owner,
        (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='bm' AND p.proname=ANY(ARRAY[
            'create_payout','get_payout','list_payouts','create_permanent_vendor',
            'project_payout_revision','payout_payroll_private_authorized',
            'correct_payout','cancel_payout','list_payout_revisions'
          ]) AND NOT ('search_path=pg_catalog'=ANY(COALESCE(p.proconfig,ARRAY[]::text[]))))
          AS bad_search_path,
        (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='bm' AND p.proname=ANY(ARRAY[
            'create_payout','get_payout','list_payouts','create_permanent_vendor',
            'correct_payout','cancel_payout','list_payout_revisions'
          ]) AND has_function_privilege('public',p.oid,'EXECUTE')) AS public_execute`
    );
    expect(catalog.rows[0]).toEqual({
      forced_tables: 5,
      app_table_privileges: 0,
      worker_table_privileges: 0,
      bad_function_owner: 0,
      bad_search_path: 0,
      public_execute: 0
    });
  });

  it("BM-014 corrects payouts with immutable history, idempotency, and active-list head semantics", async () => {
    const target = await fixture("bm014-correct");
    const evidenceId = await cleanEvidence(target, target.locationA);
    const created = await createPayout(pool, payoutInput(target, {
      notes: "Initial owner expense",
      evidenceIds: [evidenceId],
      amount: { currency: "USD", minorUnits: "100" }
    }));
    expect(created).toMatchObject({
      version: 1,
      revisionNumber: 1,
      correctionDeadlineAt: created.editableUntil,
      isActiveForOperationalTotals: true
    });

    const key = randomUUID();
    const correction = await correctPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id,
      expectedVersion: created.version,
      occurredAt: "2026-09-18T11:00:00-04:00",
      notes: "Corrected owner expense",
      evidenceIds: [evidenceId],
      method: "Check",
      purpose: "Owner Expense",
      amount: { currency: "USD", minorUnits: "125" },
      checkNumber: "CHK-014",
      idempotencyKey: key
    });
    expect(correction.payout).toMatchObject({
      id: created.id,
      version: 2,
      revisionNumber: 2,
      status: "active",
      occurredAt: "2026-09-18T15:00:00+00:00",
      correctionDeadlineAt: created.editableUntil,
      isActiveForOperationalTotals: true,
      method: "Check",
      amount: { currency: "USD", minorUnits: "125" },
      checkNumber: "CHK-014"
    });
    expect(correction.revision).toMatchObject({
      revision_number: 2,
      transition: "corrected",
      payout: { id: created.id, version: 2 }
    });
    await expect(correctPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id,
      expectedVersion: created.version,
      occurredAt: "2026-09-18T11:00:00-04:00",
      notes: "Corrected owner expense",
      evidenceIds: [evidenceId],
      method: "Check",
      purpose: "Owner Expense",
      amount: { currency: "USD", minorUnits: "125" },
      checkNumber: "CHK-014",
      idempotencyKey: key
    })).resolves.toEqual(correction);
    await expect(correctPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id,
      expectedVersion: created.version,
      occurredAt: "2026-09-18T11:00:00-04:00",
      notes: "Different payload",
      evidenceIds: [evidenceId],
      method: "Check",
      purpose: "Owner Expense",
      amount: { currency: "USD", minorUnits: "125" },
      checkNumber: "CHK-014",
      idempotencyKey: key
    })).rejects.toMatchObject({ conflictKind: "IDEMPOTENCY_CONFLICT" });
    await expect(correctPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id,
      expectedVersion: created.version,
      occurredAt: "2026-09-18T11:00:00-04:00",
      method: "Cash",
      purpose: "Owner Expense",
      amount: { currency: "USD", minorUnits: "130" },
      idempotencyKey: randomUUID()
    })).rejects.toBeInstanceOf(OperationsConflictError);

    const oldDay = await listPayouts(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      businessDate: "2026-09-17"
    });
    expect(oldDay.items).toEqual([]);
    const newDay = await listPayouts(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      businessDate: "2026-09-18"
    });
    expect(newDay.items).toHaveLength(1);
    expect(newDay.items[0]).toMatchObject({ id: created.id, version: 2 });

    const history = await listPayoutRevisions(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id,
      limit: 1
    });
    expect(history).not.toBeNull();
    expect(history?.items).toHaveLength(1);
    expect(history?.items[0]).toMatchObject({ revision_number: 1, transition: "created" });
    expect(history?.nextRevisionNumber).toBe(1);
    await expect(listPayoutRevisions(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id,
      afterRevisionNumber: history?.nextRevisionNumber ?? undefined
    })).resolves.toMatchObject({
      items: [expect.objectContaining({ revision_number: 2, transition: "corrected" })],
      nextRevisionNumber: null
    });
  });

  it("BM-014 cancellation is retained, idempotent, and excluded from active payout pages", async () => {
    const target = await fixture("bm014-cancel");
    const evidenceId = await cleanEvidence(target, target.locationA);
    const cancellationReason = "Duplicate payout entered in error.";
    const created = await createPayout(pool, payoutInput(target, {
      evidenceIds: [evidenceId],
      amount: { currency: "USD", minorUnits: "200" }
    }));
    const key = randomUUID();
    const cancelled = await cancelPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id,
      expectedRevisionId: created.revisionId ?? (() => { throw new Error("revision id missing"); })(),
      cancellationReason,
      idempotencyKey: key
    });
    expect(cancelled.payout).toMatchObject({
      id: created.id,
      version: 2,
      status: "cancelled",
      isActiveForOperationalTotals: false,
      cancellation: {
        cancelledBy: target.owner.userId,
        reason: cancellationReason
      }
    });
    expect(cancelled.revision).toMatchObject({ revision_number: 2, transition: "cancelled" });
    expect(cancelled.revision.payout).toMatchObject({
      cancellation: { reason: cancellationReason }
    });
    const replayed = await cancelPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id,
      expectedRevisionId: created.revisionId ?? "",
      cancellationReason,
      idempotencyKey: key
    });
    expect(replayed).toEqual(cancelled);
    await expect(cancelPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id,
      expectedVersion: 2,
      cancellationReason: "Second cancellation",
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ conflictKind: "STATE_CONFLICT" });
    await expect(correctPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id,
      expectedVersion: 2,
      occurredAt: "2026-09-17T12:30:00-04:00",
      method: "Cash",
      purpose: "Owner Expense",
      amount: { currency: "USD", minorUnits: "250" },
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ conflictKind: "STATE_CONFLICT" });
    await expect(cancelPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id,
      expectedRevisionId: created.revisionId ?? "",
      cancellationReason: "Changed duplicate reason",
      idempotencyKey: key
    })).rejects.toMatchObject({ conflictKind: "IDEMPOTENCY_CONFLICT" });

    const detail = await getPayout(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id
    });
    expect(detail).toMatchObject({ id: created.id, status: "cancelled", version: 2 });
    expect(detail).toHaveProperty("cancellation");
    expect(detail).toMatchObject({ cancellation: { reason: cancellationReason } });
    const page = await listPayouts(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      businessDate: "2026-09-17"
    });
    expect(page.items).toEqual([]);
    assertNoNestedKeyOrValue(page, "reason", cancellationReason);
    const cancelledPage = await listPayouts(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      businessDate: "2026-09-17",
      status: "cancelled"
    });
    expect(cancelledPage.items).toHaveLength(1);
    expect(cancelledPage.items[0]).toMatchObject({ id: created.id, status: "cancelled" });
    assertNoNestedKeyOrValue(cancelledPage, "reason", cancellationReason);
    const allPage = await listPayouts(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      businessDate: "2026-09-17",
      status: "all"
    });
    expect(allPage.items).toHaveLength(1);
    expect(allPage.items[0]).toMatchObject({ id: created.id, status: "cancelled" });
    assertNoNestedKeyOrValue(allPage, "reason", cancellationReason);
    const history = await listPayoutRevisions(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id
    });
    expect(history).toMatchObject({
      items: [
        expect.objectContaining({ revision_number: 1, transition: "created" }),
        expect.objectContaining({ revision_number: 2, transition: "cancelled" })
      ],
      nextRevisionNumber: null
    });
    expect(history?.items[1]?.payout).toMatchObject({
      cancellation: { reason: cancellationReason }
    });

    const stored = await inspector.query<{
      reason: string; revision_json: unknown; cancellation_count: string;
      audit_details: unknown; outbox_payload: unknown; outbox_actor: unknown;
      event_type: string; aggregate_version: number; stored_response: unknown;
    }>(
      `SELECT cancellation.reason,
              to_jsonb(revision.*) AS revision_json,
              (SELECT count(*)::text FROM bm.payout_cancellations
                WHERE tenant_id=$1 AND operation_record_id=$2) AS cancellation_count,
              audit.details AS audit_details,
              outbox.payload AS outbox_payload,
              outbox.actor AS outbox_actor,
              outbox.event_type,
              outbox.aggregate_version,
              command.response AS stored_response
         FROM bm.payout_cancellations AS cancellation
         JOIN bm.operation_record_revisions AS revision
           ON revision.tenant_id=cancellation.tenant_id
          AND revision.id=cancellation.operation_revision_id
         JOIN bm.audit_events AS audit
           ON audit.tenant_id=cancellation.tenant_id
          AND audit.record_id=cancellation.operation_record_id
          AND audit.record_version=revision.version
         JOIN bm.outbox_events AS outbox
           ON outbox.tenant_id=cancellation.tenant_id
          AND outbox.aggregate_id=cancellation.operation_record_id
          AND outbox.aggregate_version=revision.version
         JOIN bm.idempotency_records AS command
           ON command.tenant_id=cancellation.tenant_id
          AND command.operation='operations.payout.cancel'
        WHERE cancellation.tenant_id=$1 AND cancellation.operation_record_id=$2`,
      [target.tenantId, created.id]
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]).toMatchObject({
      reason: cancellationReason,
      cancellation_count: "1",
      event_type: "operation.changed.v1",
      aggregate_version: 2
    });
    assertNoNestedKeyOrValue(stored.rows[0]?.revision_json, "reason", cancellationReason);
    assertNoNestedKeyOrValue(stored.rows[0]?.audit_details, "reason", cancellationReason);
    assertNoNestedKeyOrValue(stored.rows[0]?.outbox_payload, "reason", cancellationReason);
    assertNoNestedKeyOrValue(stored.rows[0]?.outbox_actor, "reason", cancellationReason);
    assertNoNestedKeyOrValue(stored.rows[0]?.stored_response, "reason", cancellationReason);

    const payrollSubject = await actorAt(target, "employee", [target.locationA]);
    const payrollCreator = await actorAt(target, "manager", [target.locationA]);
    await grant(target, payrollCreator, target.locationA, "operations", ["view", "create", "cancel"], ["operations.*"]);
    const payroll = await createPayout(pool, payoutInput(target, {
      sessionId: payrollCreator.sessionId,
      purpose: "Payroll",
      paySubjectId: payrollSubject.employeeLocationIds[0],
      amount: { currency: "USD", minorUnits: "333" }
    }));
    expect(payroll).toMatchObject({ projection: "creator_amount" });
    const payrollKey = randomUUID();
    const creatorCancelled = await cancelPayout(pool, {
      sessionId: payrollCreator.sessionId,
      locationId: target.locationA,
      recordId: payroll.id,
      expectedRevisionId: payroll.revisionId ?? (() => { throw new Error("payroll revision id missing"); })(),
      cancellationReason,
      idempotencyKey: payrollKey
    });
    expect(creatorCancelled.payout).toMatchObject({
      id: payroll.id,
      projection: "creator_amount",
      status: "cancelled",
      amount: { currency: "USD", minorUnits: "333" }
    });
    expect(creatorCancelled.payout).not.toHaveProperty("cancellation");
    expect(creatorCancelled.revision.payout).not.toHaveProperty("cancellation");
    assertNoNestedKeyOrValue(creatorCancelled, "reason", cancellationReason);
    await expect(cancelPayout(pool, {
      sessionId: payrollCreator.sessionId,
      locationId: target.locationA,
      recordId: payroll.id,
      expectedRevisionId: payroll.revisionId ?? "",
      cancellationReason,
      idempotencyKey: payrollKey
    })).resolves.toEqual(creatorCancelled);
    const creatorDetail = await getPayout(pool, {
      sessionId: payrollCreator.sessionId,
      locationId: target.locationA,
      recordId: payroll.id
    });
    expect(creatorDetail).toMatchObject({ projection: "creator_amount", status: "cancelled" });
    assertNoNestedKeyOrValue(creatorDetail, "reason", cancellationReason);
    await expect(listPayoutRevisions(pool, {
      sessionId: payrollCreator.sessionId,
      locationId: target.locationA,
      recordId: payroll.id
    })).resolves.toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ revision_number: 2, transition: "cancelled" })
      ])
    });
    const creatorHistory = await listPayoutRevisions(pool, {
      sessionId: payrollCreator.sessionId,
      locationId: target.locationA,
      recordId: payroll.id
    });
    assertNoNestedKeyOrValue(creatorHistory, "reason", cancellationReason);

    const restrictedViewer = await actorAt(target, "manager", [target.locationA]);
    await grant(target, restrictedViewer, target.locationA, "operations", ["view"], ["operations.*"]);
    const restrictedDetail = await getPayout(pool, {
      sessionId: restrictedViewer.sessionId,
      locationId: target.locationA,
      recordId: payroll.id
    });
    expect(restrictedDetail).toEqual({
      id: payroll.id,
      version: 2,
      originalAuthorId: payrollCreator.membershipId,
      businessDate: "2026-09-17",
      status: "cancelled",
      purpose: "Payroll",
      projection: "restricted"
    });
    expect(Object.keys(restrictedDetail ?? {}).sort()).toEqual([
      "businessDate", "id", "originalAuthorId", "projection", "purpose", "status", "version"
    ]);
    assertNoNestedKeyOrValue(restrictedDetail, "reason", cancellationReason);
    await expect(listPayoutRevisions(pool, {
      sessionId: restrictedViewer.sessionId,
      locationId: target.locationA,
      recordId: payroll.id
    })).resolves.toBeNull();

    await rawPayrollGrant(target, payrollCreator, target.locationA);
    await expect(getPayout(pool, {
      sessionId: payrollCreator.sessionId,
      locationId: target.locationA,
      recordId: payroll.id
    })).resolves.toMatchObject({
      projection: "authorized",
      cancellation: { reason: cancellationReason }
    });

    const support = await supportGrant(target, {
      mode: "FULL",
      locationIds: [target.locationA],
      actions: ["view", "create", "cancel"],
      fields: ["operations.*", "payroll.*"],
      recordTypes: ["operations", "payroll"]
    });
    const supportPayroll = await createPayout(pool, payoutInput(target, {
      sessionId: support.sessionId,
      supportGrantId: support.grantId,
      purpose: "Payroll",
      paySubjectId: payrollSubject.employeeLocationIds[0],
      amount: { currency: "USD", minorUnits: "444" }
    }));
    const supportKey = randomUUID();
    await expect(cancelPayout(pool, {
      sessionId: support.sessionId,
      supportGrantId: support.grantId,
      locationId: target.locationA,
      recordId: supportPayroll.id,
      expectedRevisionId: supportPayroll.revisionId ?? "",
      cancellationReason,
      idempotencyKey: supportKey
    })).resolves.toMatchObject({
      payout: { projection: "authorized", cancellation: { reason: cancellationReason } }
    });
    await revokeSupportGrant(pool, {
      sessionId: target.owner.sessionId,
      grantId: support.grantId,
      expectedVersion: support.grantVersion,
      notes: "Synthetic reason visibility revoke",
      idempotencyKey: randomUUID()
    });
    await expect(cancelPayout(pool, {
      sessionId: support.sessionId,
      supportGrantId: support.grantId,
      locationId: target.locationA,
      recordId: supportPayroll.id,
      expectedRevisionId: supportPayroll.revisionId ?? "",
      cancellationReason,
      idempotencyKey: supportKey
    })).rejects.toMatchObject({ code: "42501" });

    await expect(inspector.query(
      `UPDATE bm.payout_cancellations SET reason='mutated'
        WHERE tenant_id=$1 AND operation_record_id=$2`,
      [target.tenantId, created.id]
    )).rejects.toMatchObject({ code: "55000" });
    await expect(withApplicationTransaction(pool, (client) => client.query(
      "SELECT reason FROM bm.payout_cancellations WHERE tenant_id=$1",
      [target.tenantId]
    ))).rejects.toMatchObject({ code: "42501" });
    expect((await inspector.query<{ reason: string }>(
      "SELECT reason FROM bm.payout_cancellations WHERE tenant_id=$1 AND operation_record_id=$2",
      [target.tenantId, created.id]
    )).rows).toEqual([{ reason: cancellationReason }]);

    const foreign = await fixture("bm014-cancel-outsider");
    expect(await getPayout(pool, {
      sessionId: foreign.owner.sessionId,
      locationId: target.locationA,
      recordId: created.id
    })).toBeNull();
  });

  it("Phase 1c: Reverse needs a reason and cancels the payout through the existing undo path", async () => {
    const target = await fixture("owner-reverse");
    const manager = await actorAt(target, "manager", [target.locationA]);
    const payout = await createPayout(pool, payoutInput(target));
    const recordId = String((payout as unknown as { id: string }).id);
    const allocation = randomUUID();
    const client = await inspector.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE bm_queue_executor");
      await client.query("SELECT set_config('app.actor_id',$1,true)", [manager.userId]);
      await client.query("SELECT bm.record_owner_confirmation($1,$2,'payroll_payout','payout',$3,NULL,false)",
        [target.tenantId, target.locationA, recordId]);
      await client.query("SELECT bm.record_owner_confirmation($1,$2,'payroll_allocation','payroll_allocation',$3,NULL,false)",
        [target.tenantId, target.locationA, allocation]);
      await client.query("COMMIT");
    } finally { client.release(); }
    const appQuery = <T extends object>(text: string, values: unknown[]) =>
      withApplicationTransaction(pool, (app) => app.query<T>(text, values));
    const list = await appQuery<{ result: { id: string; kind: string }[] }>(
      "SELECT bm.list_owner_confirmations($1,50) AS result", [target.owner.sessionId]);
    const idOf = (kind: string) => String(list.rows[0]?.result.find((item) => item.kind === kind)?.id);
    const payoutItem = idOf("payroll_payout"), allocationItem = idOf("payroll_allocation");

    await expect(appQuery("SELECT bm.reverse_owner_confirmation($1,$2,$3)", [target.owner.sessionId, payoutItem, "  "]))
      .rejects.toMatchObject({ code: "BM422" });
    await expect(appQuery("SELECT bm.reverse_owner_confirmation($1,$2,$3)", [manager.sessionId, payoutItem, "Not mine"]))
      .rejects.toMatchObject({ code: "42501" });
    await expect(appQuery("SELECT bm.resolve_owner_confirmation($1,$2,'reversed')", [target.owner.sessionId, payoutItem]))
      .rejects.toMatchObject({ code: "BM422" });
    // No undo path exists for an allocation: it can only be confirmed.
    await expect(appQuery("SELECT bm.reverse_owner_confirmation($1,$2,$3)", [target.owner.sessionId, allocationItem, "Wrong employee"]))
      .rejects.toMatchObject({ code: "BM409" });

    await appQuery("SELECT bm.reverse_owner_confirmation($1,$2,$3)", [target.owner.sessionId, payoutItem, "Recorded against the wrong week"]);
    const state = await inspector.query<{ current_state: string }>(
      "SELECT current_state FROM bm.operation_records WHERE tenant_id=$1 AND id=$2", [target.tenantId, recordId]);
    expect(state.rows[0]?.current_state).toBe("cancelled");
    const saved = await inspector.query<{ status: string; resolution_reason: string }>(
      "SELECT status, resolution_reason FROM bm.owner_confirmations WHERE tenant_id=$1 AND id=$2", [target.tenantId, payoutItem]);
    expect(saved.rows[0]).toEqual({ status: "reversed", resolution_reason: "Recorded against the wrong week" });
    await expect(appQuery("SELECT bm.reverse_owner_confirmation($1,$2,$3)", [target.owner.sessionId, payoutItem, "Again"]))
      .rejects.toMatchObject({ code: "BM404" });
  });
});
