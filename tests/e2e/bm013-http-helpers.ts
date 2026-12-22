import { createHmac, randomUUID } from "node:crypto";
import { expect, type Browser, type BrowserContext } from "@playwright/test";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createScheduleVersion,
  createTenantFoundation,
  createTemporaryCoverageGrantForSubject,
  delegatePermission,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  withTenantTransaction,
  type DatabasePool,
  type TenantClient
} from "@bm/database";
import { restrictPartner } from "../support/restricted-partner.js";

export interface HttpActor {
  readonly userId: string;
  readonly membershipId?: string;
  readonly sessionId: string;
  readonly sessionToken: string;
  readonly employeeLocationIds: readonly string[];
  readonly supportGrantId?: string;
}

export interface HttpTenant {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly locations: readonly [string, string, string];
  readonly owner: HttpActor;
}

export function requiredDatabaseUrl(name: "TEST_DATABASE_URL" | "TEST_MIGRATION_DATABASE_URL"): string {
  const value = process.env[name];
  if (value === undefined) throw new Error(`BM-013 HTTP tests require ${name}.`);
  return value;
}

export function runtimePool(): DatabasePool {
  return createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
}

export function inspectionPool(): DatabasePool {
  return createDatabasePool(requiredDatabaseUrl("TEST_MIGRATION_DATABASE_URL"));
}

// Privileged synthetic fixture setup does not assume the runtime application
// role. Its tenant context exists only for the duration of this transaction.
export async function withInspectionTenant<T>(
  pool: DatabasePool, tenantId: string, inspect: (client: TenantClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
    const result = await inspect(client);
    await client.query("COMMIT");
    return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

async function createSession(
  pool: DatabasePool,
  userId: string,
  tenantId: string | null,
  supportGrantId: string | null = null,
  options: { readonly expiresAt?: string; readonly authenticatedAt?: string } = {}
): Promise<Pick<HttpActor, "sessionId" | "sessionToken">> {
  const sessionId = randomUUID();
  const sessionToken = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,
        selected_tenant_id,selected_support_grant_id)
     VALUES ($1,$2,$3,COALESCE($4::timestamptz,statement_timestamp()+interval '4 hours'),
             'passkey',COALESCE($5::timestamptz,statement_timestamp()),$6,$7)`,
    [sessionId, userId, sessionToken, options.expiresAt ?? null,
      options.authenticatedAt ?? null, tenantId, supportGrantId]
  );
  return { sessionId, sessionToken };
}

export async function createHttpTenant(pool: DatabasePool, label: string): Promise<HttpTenant> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locations = [randomUUID(), randomUUID(), randomUUID()] as const;
  await createTenantFoundation(pool, {
    tenantId,
    tenantName: `${label} tenant`,
    legalEntityId,
    legalEntityName: `${label} entity`,
    locationId: locations[0],
    locationName: `${label} location A`,
    locationType: "gas_station",
    timezone: "UTC",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "00:00:00"
  });
  await withTenantTransaction(pool, tenantId, (client) => client.query(
    `INSERT INTO bm.locations
       (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
        currency_precision,pnc_window_cutoff,business_day_cutoff)
     VALUES ($1,$2,$4,$5,'gas_station','UTC','USD',2,'22:00','00:00'),
            ($1,$3,$4,$6,'restaurant','UTC','USD',2,'22:00','00:00')`,
    [tenantId, locations[1], locations[2], legalEntityId,
      `${label} location B`, `${label} location C`]
  ));
  const userId = await provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.invalid`,
    name: `${label} owner`,
    emailVerified: true
  });
  const membershipId = await provisionTenantPrimaryOwner(pool, tenantId, userId);
  const session = await createSession(pool, userId, tenantId);
  return {
    tenantId,
    legalEntityId,
    locations,
    owner: { userId, membershipId, ...session, employeeLocationIds: [] }
  };
}

export async function createTenantActor(
  pool: DatabasePool,
  target: HttpTenant,
  role: "partner" | "manager" | "employee",
  locationIds: readonly string[],
  label: string
): Promise<HttpActor> {
  const userId = await provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.invalid`,
    name: `${label} ${role}`,
    emailVerified: true
  });
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role,
    idempotencyKey: randomUUID()
  });
  if (role === "partner") await restrictPartner(pool, { tenantId: target.tenantId, ownerUserId: target.owner.userId, membershipId });
  const employeeLocationIds: string[] = [];
  if (role !== "partner") {
    for (const locationId of locationIds) {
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
  }
  const session = await createSession(pool, userId, target.tenantId);
  return { userId, membershipId, ...session, employeeLocationIds };
}

export async function grantPermission(
  pool: DatabasePool,
  target: HttpTenant,
  actor: HttpActor,
  locationId: string | null,
  feature: "operations" | "payroll" | "evidence" | "schedules" | "financial_reports",
  actions: readonly ("view" | "create" | "edit" | "cancel" | "manage_settings" | "export")[],
  fields: readonly string[]
): Promise<string> {
  if (actor.membershipId === undefined) throw new Error("Tenant membership required for delegation.");
  return delegatePermission(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectMembershipId: actor.membershipId,
    grant: { locationId, feature, actions, fields, canDelegate: false },
    idempotencyKey: randomUUID()
  });
}

export async function grantOperations(
  pool: DatabasePool,
  target: HttpTenant,
  actor: HttpActor,
  locationId: string,
  actions: readonly ("view" | "create" | "edit" | "cancel" | "manage_settings")[] = ["view", "create", "manage_settings"]
): Promise<string> {
  return grantPermission(pool, target, actor, locationId, "operations", actions,
    ["operations.*", "operations.vendors"]);
}

export async function grantTemporaryCoverage(
  pool: DatabasePool,
  target: HttpTenant,
  actor: HttpActor,
  locationId: string,
  actions: readonly ("view" | "create" | "cancel")[] = ["view", "create"]
): Promise<{ readonly temporaryCoverageGrantId: string; readonly version: number }> {
  if (actor.membershipId === undefined) throw new Error("Coverage subject membership is missing.");
  return createTemporaryCoverageGrantForSubject(pool, {
    sessionId: target.owner.sessionId,
    locationId,
    subjectMembershipId: actor.membershipId,
    startsAt: new Date(Date.now() - 60_000).toISOString(),
    endsAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    actions,
    fields: ["operations.*"],
    reason: "BM-013 HTTP actual coverage",
    idempotencyKey: randomUUID()
  });
}

export async function publishGraceOnlyAssignment(
  pool: DatabasePool,
  target: HttpTenant,
  actor: HttpActor,
  locationId: string
): Promise<void> {
  const employeeLocationId = actor.employeeLocationIds[0];
  if (employeeLocationId === undefined) throw new Error("Grace fixture assignment is missing.");
  const now = Math.floor(Date.now() / 1000) * 1000;
  const startsAt = new Date(now + 15 * 60_000);
  const endsAt = new Date(now + 45 * 60_000);
  const draft = await createScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    locationId,
    label: "BM-013 HTTP grace-only assignment",
    idempotencyKey: randomUUID()
  });
  await publishScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    scheduleVersionId: draft.scheduleVersionId,
    expectedScheduleVersion: draft.version,
    assignments: [{
      employeeLocationId,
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
}

export async function createSupportActor(
  runtime: DatabasePool,
  inspector: DatabasePool,
  target: HttpTenant,
  input: {
    readonly label: string;
    readonly mode?: "READ_ONLY" | "FULL";
    readonly status?: "approved" | "revoked";
    readonly expires?: "future" | "past";
    readonly endsAt?: string;
    readonly locations?: readonly string[];
    readonly actions?: readonly ("view" | "create" | "settings" | "export")[];
    readonly fields?: readonly string[];
    readonly recordTypes?: readonly ("locations" | "operations" | "payroll" | "evidence" | "scheduling" | "reports")[];
    readonly selected?: boolean;
  }
): Promise<HttpActor> {
  const userId = await provisionIdentity(runtime, {
    email: `${input.label}-${randomUUID()}@example.invalid`,
    name: input.label,
    emailVerified: true
  });
  await runtime.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [userId]);
  const selected = input.selected ?? true;
  if (input.mode === undefined) {
    const session = await createSession(runtime, userId, null);
    return { userId, ...session, employeeLocationIds: [] };
  }
  const grantId = randomUUID();
  const recordTypes = input.recordTypes ?? ["operations"];
  const actions = input.actions ?? ["view"];
  const fields = input.fields ?? ["operations.*"];
  const locations = input.locations ?? [target.locations[0]];
  await inspector.query(
    `INSERT INTO bm.support_grants
       (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
        starts_at,ends_at,status,requested_by_user_id,approved_by_membership_id,
        approved_at,record_types,public_actions,public_fields,scope_contract_version,
        revoked_at,revoked_by_user_id,revoked_actor_kind)
     VALUES ($1,$2,$3,$4,$5::uuid[],bm.support_internal_features($6::text[]),
       bm.support_internal_actions($7::text[]),bm.support_internal_fields($8::text[]),
       statement_timestamp()-interval '2 minutes',
       COALESCE($13::timestamptz,CASE WHEN $9='past' THEN statement_timestamp()-interval '1 minute'
            ELSE statement_timestamp()+interval '1 hour' END),
       $10,$3,$11,statement_timestamp()-interval '1 minute',$6::text[],$7::text[],$8::text[],1,
       CASE WHEN $10='revoked' THEN statement_timestamp() ELSE NULL END,
       CASE WHEN $10='revoked' THEN $12::uuid ELSE NULL END,
       CASE WHEN $10='revoked' THEN 'owner' ELSE NULL END)`,
    [target.tenantId, grantId, userId, input.mode, [...locations], [...recordTypes],
      [...actions], [...fields], input.expires ?? "future", input.status ?? "approved",
      target.owner.membershipId, target.owner.userId, input.endsAt ?? null]
  );
  const session = await createSession(runtime, userId,
    selected ? target.tenantId : null, selected ? grantId : null);
  return { userId, ...session, employeeLocationIds: [], supportGrantId: grantId };
}

export async function createExpiredSessionActor(
  pool: DatabasePool,
  target: HttpTenant,
  label: string
): Promise<HttpActor> {
  const userId = await provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.invalid`, name: label, emailVerified: true
  });
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role: "partner",
    idempotencyKey: randomUUID()
  });
  const session = await createSession(pool, userId, target.tenantId, null, {
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
    authenticatedAt: new Date(Date.now() - 13 * 60 * 60_000).toISOString()
  });
  return { userId, membershipId, ...session, employeeLocationIds: [] };
}

export async function actorContext(
  browser: Browser,
  actor: HttpActor,
  timezoneId?: string
): Promise<BrowserContext> {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (secret === undefined) throw new Error("BETTER_AUTH_SECRET is required for HTTP session cookies.");
  const signature = createHmac("sha256", secret).update(actor.sessionToken).digest("base64");
  const context = await browser.newContext(timezoneId === undefined ? {} : { timezoneId });
  await context.addCookies([{
    name: "bm.session_token",
    value: `${actor.sessionToken}.${signature}`,
    domain: "localhost",
    path: "/",
    httpOnly: true,
    secure: false,
    sameSite: "Lax",
    expires: Math.floor(Date.now() / 1000) + 4 * 60 * 60
  }]);
  return context;
}

export function mutationHeaders(key = randomUUID()): Record<string, string> {
  return {
    origin: "http://localhost:3100",
    "content-type": "application/json",
    "idempotency-key": key,
    // Managers, partners and owners may confirm amounts above the location cap; employees cannot.
    "x-bm-confirm-large-amount": "yes"
  };
}

export function ownerExpenseBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    occurred_at: new Date().toISOString(),
    shift_assignment_id: null,
    method: "Cash",
    purpose: "Owner Expense",
    amount: { currency: "USD", minor_units: "101" },
    ...overrides
  };
}

export function vendorBody(
  vendorId: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return ownerExpenseBody({
    method: "Check",
    purpose: "Vendor",
    vendor_id: vendorId,
    invoice_number: "BM013-HTTP",
    ...overrides
  });
}

export async function expectErrorEnvelope(
  response: { status(): number; json(): Promise<unknown>; headers(): Record<string, string> },
  status: number,
  code: string
): Promise<Record<string, unknown>> {
  expect(response.status()).toBe(status);
  const body = await response.json() as Record<string, unknown>;
  // FX-02: the error object may also name the sender's own fields (contract `Error.fields`). Nothing else is allowed.
  const { fields, ...envelope } = body;
  expect(envelope).toEqual({ code, request_id: expect.any(String), message: expect.any(String) });
  if (fields !== undefined) {
    expect(fields !== null && typeof fields === "object" && !Array.isArray(fields)).toBe(true);
    const entries = Object.entries(fields as Record<string, unknown>);
    expect(entries.length).toBeGreaterThan(0);
    for (const [name, message] of entries) {
      expect(name).toMatch(/^[A-Za-z0-9_.]{1,64}$/u);
      expect(typeof message === "string" && message.length > 0 && message.length <= 200).toBe(true);
    }
  }
  expect(response.headers()["cache-control"]).toContain("no-store");
  return body;
}

export async function createCleanEvidence(
  inspector: DatabasePool,
  target: HttpTenant,
  locationId: string,
  sensitivity: "operational" | "payroll" | "mixed" = "operational",
  purpose: "entry_attachment" | "pos_report" = "entry_attachment"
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
       VALUES ($1,$2,1,'evidence.pdf','application/pdf',32,$3,'local_private',$4,$5)`,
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

export async function createPayrollSubject(
  pool: DatabasePool,
  inspector: DatabasePool,
  target: HttpTenant,
  locationId: string,
  input: { readonly activeFrom?: string; readonly activeUntil?: string; readonly revokeAt?: string } = {}
): Promise<string> {
  const actor = await createTenantActor(pool, target, "employee", [locationId], "payroll-subject");
  if (actor.membershipId === undefined || actor.employeeLocationIds[0] === undefined) {
    throw new Error("Payroll subject fixture is incomplete.");
  }
  await inspector.query(
    `UPDATE bm.tenant_memberships
        SET activated_at='2020-01-01T00:00:00Z',updated_at=statement_timestamp()
      WHERE tenant_id=$1 AND id=$2`,
    [target.tenantId, actor.membershipId]
  );
  await inspector.query(
    `UPDATE bm.employee_location_assignments
        SET active_from=$3::date,active_until=$4::date,
            status=CASE WHEN $4::date < CURRENT_DATE THEN 'inactive' ELSE status END
      WHERE tenant_id=$1 AND id=$2`,
    [target.tenantId, actor.employeeLocationIds[0], input.activeFrom ?? "2020-01-01",
      input.activeUntil ?? null]
  );
  if (input.revokeAt !== undefined) {
    await inspector.query(
      `UPDATE bm.tenant_memberships SET status='revoked',revoked_at=$3::timestamptz
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, actor.membershipId, input.revokeAt]
    );
  }
  return actor.employeeLocationIds[0];
}

export async function operationCounts(inspector: DatabasePool, tenantId: string): Promise<Record<string, string>> {
  const result = await inspector.query<Record<string, string>>(
    `SELECT
       (SELECT count(*)::text FROM bm.operation_records WHERE tenant_id=$1 AND kind='payout') AS payouts,
       (SELECT count(*)::text FROM bm.idempotency_records WHERE tenant_id=$1
         AND operation='operations.payout.create') AS payout_commands,
       (SELECT count(*)::text FROM bm.audit_events WHERE tenant_id=$1
         AND action='operations.payout.created') AS payout_audits,
       (SELECT count(*)::text FROM bm.outbox_events WHERE tenant_id=$1
         AND aggregate_type='payout') AS payout_outbox,
       (SELECT count(*)::text FROM bm.economic_events WHERE tenant_id=$1) AS economic_events,
       (SELECT count(*)::text FROM bm.permanent_vendors WHERE tenant_id=$1) AS vendors,
       (SELECT count(*)::text FROM bm.permanent_vendor_locations WHERE tenant_id=$1) AS bindings,
       (SELECT count(*)::text FROM bm.idempotency_records WHERE tenant_id=$1
         AND operation='operations.vendor.create') AS vendor_commands,
       (SELECT count(*)::text FROM bm.audit_events WHERE tenant_id=$1
         AND action='operations.vendor.created') AS vendor_audits`,
    [tenantId]
  );
  return result.rows[0] ?? {};
}

/**
 * Owner, 17 Nov 2026 (migration 154): a manager now starts with everything the owner has at their stores. Tests of
 * narrow, step-by-step delegation first switch every area off (except Team & access, the old manager default), as the
 * owner can on the People page, and then grant exactly what they test.
 */
export async function managerStartsNarrow(target: HttpTenant, manager: HttpActor): Promise<void> {
  if (manager.membershipId === undefined) throw new Error("Manager membership missing");
  const inspect = inspectionPool();
  try {
    await inspect.query(
      `INSERT INTO bm.manager_access_off (tenant_id, location_id, membership_id, area, set_by)
       SELECT $1, a.location_id, $2, area, $3 FROM bm.employee_location_assignments a,
              unnest(ARRAY['operations','schedules','pay','reports','settings']) AS area
        WHERE a.tenant_id = $1 AND a.employee_membership_id = $2 ON CONFLICT DO NOTHING`,
      [target.tenantId, manager.membershipId, target.owner.userId]);
    // Fixture only: remove what the full-access sync added for those areas, as switching them off on the People page does.
    await inspect.query(`DELETE FROM bm.permission_grants WHERE tenant_id = $1 AND membership_id = $2
       AND bm.manager_area_of(feature) IN ('operations','schedules','pay','reports','settings')`, [target.tenantId, manager.membershipId]);
  } finally { await inspect.end(); }
}
