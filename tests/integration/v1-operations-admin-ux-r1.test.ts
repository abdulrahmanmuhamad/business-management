import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateKeysetPlan } from "../support/keyset-plan";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  applyLocationOperationsPreset,
  assignLocation,
  createDatabasePool,
  createLocation,
  createTenantFoundation,
  delegatePermission,
  pageCurrentPublishedScheduleAssignments,
  pageLocationAccessSetup,
  pageLocationShiftTemplates,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  revokePermission
} from "../../packages/database/src/index.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (!runtimeUrl || !migrationUrl) throw new Error("R1 remediation tests require isolated test database URLs.");

const runtime = createDatabasePool(runtimeUrl);
const inspector = createDatabasePool(migrationUrl);
let tenantId: string, ownerId: string, ownerMembershipId: string, ownerSession: string;
let locationA: string, locationB: string;
let managerId: string, managerMembershipId: string, managerSession: string;
let managerOperationsGrantId: string, managerSchedulesGrantId: string;
let employeeAMembershipId: string, employeeAAssignmentId: string;
let employeeBMembershipId: string, unassignedMembershipId: string;

function required<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) throw new Error(message);
  return value;
}

async function createSession(userId: string, selectedTenantId: string): Promise<string> {
  const sessionId = randomUUID();
  await inspector.query(
    `INSERT INTO bm_auth.sessions
      (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [sessionId, userId, randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""), selectedTenantId]
  );
  return sessionId;
}

async function addPerson(name: string, role: "manager" | "employee", location?: string) {
  const userId = await provisionIdentity(runtime, {
    email: `${name.toLowerCase().replaceAll(" ", "-")}-${randomUUID()}@example.test`,
    name,
    emailVerified: true
  });
  const membershipId = await addTenantMembership(runtime, {
    tenantId, actorUserId: ownerId, subjectUserId: userId, role, idempotencyKey: randomUUID()
  });
  const assignmentId = location === undefined ? undefined : await assignLocation(runtime, {
    tenantId, actorUserId: ownerId, membershipId, locationId: location,
    role, activeFrom: "2026-01-01", idempotencyKey: randomUUID()
  });
  return { userId, membershipId, assignmentId };
}

beforeAll(async () => {
  tenantId = randomUUID();
  locationA = randomUUID();
  const legalEntityId = randomUUID();
  await createTenantFoundation(runtime, {
    tenantId, legalEntityId, locationId: locationA,
    tenantName: "R1 confidentiality tenant", legalEntityName: "R1 entity",
    locationName: "R1 location A", locationType: "gas_station", timezone: "America/New_York",
    currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
  });
  ownerId = await provisionIdentity(runtime, {
    email: `r1-owner-${randomUUID()}@example.test`, name: "R1 owner", emailVerified: true
  });
  ownerMembershipId = await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
  ownerSession = await createSession(ownerId, tenantId);
  locationB = (await createLocation(runtime, {
    sessionId: ownerSession, legalEntityId, name: "R1 location B", type: "gas_station",
    timezone: "America/New_York", businessDayCutoff: "04:00", currency: "USD",
    pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" },
    idempotencyKey: randomUUID()
  })).id;

  const manager = await addPerson("R1 manager A", "manager", locationA);
  managerId = manager.userId;
  managerMembershipId = manager.membershipId;
  managerSession = await createSession(managerId, tenantId);
  const employeeA = await addPerson("R1 employee A", "employee", locationA);
  employeeAMembershipId = employeeA.membershipId;
  employeeAAssignmentId = required(employeeA.assignmentId, "Employee A assignment was not created.");
  employeeBMembershipId = (await addPerson("R1 employee B", "employee", locationB)).membershipId;
  unassignedMembershipId = (await addPerson("R1 unassigned", "employee")).membershipId;

  managerOperationsGrantId = await delegatePermission(runtime, {
    tenantId, actorUserId: ownerId, subjectMembershipId: managerMembershipId,
    grant: { locationId: locationA, feature: "operations", actions: ["view", "create", "edit"], fields: ["operations.*"], canDelegate: true },
    idempotencyKey: randomUUID()
  });
  managerSchedulesGrantId = await delegatePermission(runtime, {
    tenantId, actorUserId: ownerId, subjectMembershipId: managerMembershipId,
    grant: { locationId: locationA, feature: "schedules", actions: ["view", "create", "edit", "cancel", "approve"], fields: ["schedule", "operations.*"], canDelegate: true },
    idempotencyKey: randomUUID()
  });
});

afterAll(async () => {
  await Promise.all([runtime.end(), inspector.end()]);
});

describe("R1 exact-location confidentiality", () => {
  it("installs the new SECURITY DEFINER boundary with exact ownership and runtime ACLs", async () => {
    const routines = await inspector.query<{
      name: string; owner: string; settings: string[]; app_execute: boolean; worker_execute: boolean;
    }>(
      `SELECT procedure.proname AS name,pg_get_userbyid(procedure.proowner) AS owner,
              procedure.proconfig AS settings,
              has_function_privilege('bm_app',procedure.oid,'EXECUTE') AS app_execute,
              has_function_privilege('bm_worker',procedure.oid,'EXECUTE') AS worker_execute
         FROM pg_proc AS procedure JOIN pg_namespace AS namespace ON namespace.oid=procedure.pronamespace
        WHERE namespace.nspname='bm' AND procedure.proname=ANY($1::text[]) ORDER BY procedure.proname`,
      [["apply_location_operations_preset", "page_current_published_schedule_assignments",
        "page_location_access_setup", "page_location_shift_templates", "resolve_location_access_setup"]]
    );
    expect(routines.rows).toHaveLength(5);
    expect(routines.rows.every((row) => row.owner === "bm_queue_executor")).toBe(true);
    expect(routines.rows.every((row) => row.settings.includes("search_path=pg_catalog"))).toBe(true);
    expect(routines.rows.every((row) => row.worker_execute === false)).toBe(true);
    expect(routines.rows.find((row) => row.name === "resolve_location_access_setup")?.app_execute).toBe(false);
    expect(routines.rows.filter((row) => row.name !== "resolve_location_access_setup")
      .every((row) => row.app_execute)).toBe(true);
    const capability = await inspector.query<{ worker_mutates: boolean; executor_creates: boolean; app_creates: boolean }>(
      `SELECT has_table_privilege('bm_worker','bm.permission_grants','INSERT,UPDATE,DELETE') AS worker_mutates,
              has_schema_privilege('bm_queue_executor','bm','CREATE') AS executor_creates,
              has_schema_privilege('bm_app','bm','CREATE') AS app_creates`
    );
    expect(capability.rows[0]).toEqual({ worker_mutates: false, executor_creates: false, app_creates: false });
  });

  it("keeps owner administration broad while a manager sees only current location-A membership", async () => {
    const ownerMembers = await pageLocationAccessSetup(runtime, {
      sessionId: ownerSession, locationId: locationA, collection: "members", limit: 100
    });
    expect(ownerMembers.items.map((item) => item.id)).toEqual(expect.arrayContaining([
      managerMembershipId, employeeAMembershipId, employeeBMembershipId, unassignedMembershipId
    ]));

    const managerMembers = await pageLocationAccessSetup(runtime, {
      sessionId: managerSession, locationId: locationA, collection: "members", limit: 100
    });
    expect(managerMembers.items.map((item) => item.id)).toEqual(expect.arrayContaining([
      managerMembershipId, employeeAMembershipId
    ]));
    expect(managerMembers.items.map((item) => item.id)).not.toContain(employeeBMembershipId);
    expect(managerMembers.items.map((item) => item.id)).not.toContain(unassignedMembershipId);

    const managerAssignments = await pageLocationAccessSetup(runtime, {
      sessionId: managerSession, locationId: locationA, collection: "assignments", limit: 100
    });
    expect(managerAssignments.items.every((item) => item.location_id === locationA)).toBe(true);
    expect(managerAssignments.items.map((item) => item.membership_id)).not.toContain(employeeBMembershipId);
    const managerGrants = await pageLocationAccessSetup(runtime, {
      sessionId: managerSession, locationId: locationA, collection: "grants", limit: 100
    });
    expect(managerGrants.items.every((item) => item.location_id === locationA)).toBe(true);
    expect(managerGrants.items.map((item) => item.membership_id)).not.toContain(employeeBMembershipId);
    await expect(pageLocationAccessSetup(runtime, {
      sessionId: managerSession, locationId: locationB, collection: "members", limit: 100
    })).rejects.toMatchObject({ code: "42501" });
  });

  it("does not disclose another tenant and honors manager revocation on the next request", async () => {
    const otherTenant = randomUUID(), otherLocation = randomUUID(), otherEntity = randomUUID();
    await createTenantFoundation(runtime, {
      tenantId: otherTenant, legalEntityId: otherEntity, locationId: otherLocation,
      tenantName: "R1 other tenant", legalEntityName: "R1 other entity", locationName: "R1 other location",
      locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2,
      pncWindowCutoff: "22:00:00", businessDayCutoff: "00:00:00"
    });
    const otherOwner = await provisionIdentity(runtime, {
      email: `r1-other-${randomUUID()}@example.test`, name: "Other tenant owner", emailVerified: true
    });
    await provisionTenantPrimaryOwner(runtime, otherTenant, otherOwner);
    await expect(pageLocationAccessSetup(runtime, {
      sessionId: managerSession, locationId: otherLocation, collection: "members", limit: 100
    })).rejects.toMatchObject({ code: "42501" });

    const version = await inspector.query<{ version: number }>(
      "SELECT version FROM bm.permission_grants WHERE tenant_id=$1 AND id=$2", [tenantId, managerOperationsGrantId]
    );
    await revokePermission(runtime, {
      tenantId, actorUserId: ownerId, grantId: managerOperationsGrantId,
      expectedVersion: required(version.rows[0], "Manager operations grant was not found.").version, idempotencyKey: randomUUID()
    });
    await expect(pageLocationAccessSetup(runtime, {
      sessionId: managerSession, locationId: locationA, collection: "members", limit: 100
    })).rejects.toMatchObject({ code: "42501" });
    await expect(applyLocationOperationsPreset(runtime, {
      sessionId: managerSession, locationId: locationA, membershipId: employeeAMembershipId,
      kind: "employee", includeCancel: false, expectedAssignmentVersion: 1, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
  });
});

describe("R1 atomic Operations preset", () => {
  it("commits the exact preset, explicit cancellation, idempotency, and bounded replacement coherently", async () => {
    const unrelatedId = await delegatePermission(runtime, {
      tenantId, actorUserId: ownerId, subjectMembershipId: employeeAMembershipId,
      grant: { locationId: locationA, feature: "operations", actions: ["view"], fields: ["operations.*"], canDelegate: false },
      idempotencyKey: randomUUID()
    });
    const otherLocationId = await delegatePermission(runtime, {
      tenantId, actorUserId: ownerId, subjectMembershipId: employeeBMembershipId,
      grant: { locationId: locationB, feature: "operations", actions: ["view"], fields: ["operations.*"], canDelegate: false },
      idempotencyKey: randomUUID()
    });
    const key = randomUUID();
    const first = await applyLocationOperationsPreset(runtime, {
      sessionId: ownerSession, locationId: locationA, membershipId: employeeAMembershipId,
      kind: "employee", includeCancel: false, expectedAssignmentVersion: 1, idempotencyKey: key
    });
    expect(first.createdGrantIds).toHaveLength(2);
    const replay = await applyLocationOperationsPreset(runtime, {
      sessionId: ownerSession, locationId: locationA, membershipId: employeeAMembershipId,
      kind: "employee", includeCancel: false, expectedAssignmentVersion: 1, idempotencyKey: key
    });
    expect(replay).toEqual(first);
    const equivalentReplay = await applyLocationOperationsPreset(runtime, {
      sessionId: ownerSession, locationId: locationA, membershipId: employeeAMembershipId,
      kind: "employee", includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: key
    });
    expect(equivalentReplay).toEqual(first);

    await applyLocationOperationsPreset(runtime, {
      sessionId: ownerSession, locationId: locationA, membershipId: employeeAMembershipId,
      kind: "employee", includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID()
    });
    const active = await inspector.query<{ feature: string; actions: string[] }>(
      `SELECT feature,actions FROM bm.permission_grants
        WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3
          AND operations_preset AND revoked_at IS NULL ORDER BY feature`,
      [tenantId, employeeAMembershipId, locationA]
    );
    expect(active.rows).toEqual([
      { feature: "operations", actions: ["view", "create", "edit", "cancel"] },
      { feature: "schedules", actions: ["view", "create", "edit", "cancel"] }
    ]);
    await applyLocationOperationsPreset(runtime, {
      sessionId: ownerSession, locationId: locationA, membershipId: employeeAMembershipId,
      kind: "employee", includeCancel: false, expectedAssignmentVersion: 1, idempotencyKey: randomUUID()
    });
    const stillCoherent = await inspector.query<{ feature: string; actions: string[] }>(
      `SELECT feature,actions FROM bm.permission_grants
        WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3
          AND operations_preset AND revoked_at IS NULL ORDER BY feature`,
      [tenantId, employeeAMembershipId, locationA]
    );
    expect(stillCoherent.rows).toEqual([
      { feature: "operations", actions: ["view", "create", "edit", "cancel"] },
      { feature: "schedules", actions: ["view", "create", "edit", "cancel"] }
    ]);
    const preserved = await inspector.query<{ id: string; revoked_at: Date | null }>(
      "SELECT id,revoked_at FROM bm.permission_grants WHERE tenant_id=$1 AND id=ANY($2::uuid[]) ORDER BY id",
      [tenantId, [unrelatedId, otherLocationId]]
    );
    expect(preserved.rows).toHaveLength(2);
    expect(preserved.rows.every((row) => row.revoked_at === null)).toBe(true);
  });

  it("gives managers Reports, Evidence, Payroll and rates by default and lets the owner leave Payroll and rates out", async () => {
    const manager = await addPerson("1b manager preset", "manager", locationA);
    const active = async () => (await inspector.query<{ feature: string; actions: string[]; fields: string[] }>(
      `SELECT feature,actions,fields FROM bm.permission_grants
        WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3
          AND operations_preset AND revoked_at IS NULL ORDER BY feature`,
      [tenantId, manager.membershipId, locationA]
    )).rows;
    const apply = (kind: "manager" | "manager_no_payroll") => applyLocationOperationsPreset(runtime, {
      sessionId: ownerSession, locationId: locationA, membershipId: manager.membershipId,
      kind, includeCancel: false, expectedAssignmentVersion: 1, idempotencyKey: randomUUID()
    });
    await apply("manager");
    const full = await active();
    expect(full.map((row) => row.feature)).toEqual(["employee_rates", "evidence", "financial_reports", "operations", "schedules"]);
    expect(full.find((row) => row.feature === "operations")).toMatchObject({
      actions: ["view", "create", "edit", "approve"], fields: ["operations.*", "payroll"]
    });
    expect(full.find((row) => row.feature === "financial_reports")).toMatchObject({
      actions: ["view", "export"], fields: ["reports.*"]
    });
    await apply("manager_no_payroll");
    const reduced = await active();
    expect(reduced.map((row) => row.feature)).toEqual(["evidence", "financial_reports", "operations", "schedules"]);
    expect(reduced.find((row) => row.feature === "operations")?.fields).toEqual(["operations.*"]);
    await apply("manager");
    expect((await active()).map((row) => row.feature)).toEqual(["employee_rates", "evidence", "financial_reports", "operations", "schedules"]);
  });

  it("rolls back invalid, stale, injected-failure, and genuine concurrent commands without partial grants", async () => {
    const target = await addPerson("R1 rollback target", "employee", locationA);
    const count = async () => Number(required((await inspector.query<{ count: string }>(
      "SELECT count(*) FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2 AND operations_preset",
      [tenantId, target.membershipId]
    )).rows[0], "Preset count query returned no row.").count);
    await expect(applyLocationOperationsPreset(runtime, {
      sessionId: ownerSession, locationId: locationA, membershipId: target.membershipId,
      kind: "employee", includeCancel: false, expectedAssignmentVersion: 99, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM409" });
    expect(await count()).toBe(0);
    await expect(applyLocationOperationsPreset(runtime, {
      sessionId: ownerSession, locationId: locationA, membershipId: unassignedMembershipId,
      kind: "employee", includeCancel: false, expectedAssignmentVersion: 1, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM422" });
    expect(await count()).toBe(0);

    await inspector.query(`CREATE FUNCTION bm.r1_fail_preset_schedule() RETURNS trigger LANGUAGE plpgsql
      SET search_path=pg_catalog AS $$ BEGIN
        IF NEW.operations_preset AND NEW.membership_id='${target.membershipId}'::uuid AND NEW.feature='schedules'
        THEN RAISE EXCEPTION 'synthetic final-write failure'; END IF; RETURN NEW; END $$`);
    await inspector.query("CREATE TRIGGER r1_fail_preset_schedule BEFORE INSERT ON bm.permission_grants FOR EACH ROW EXECUTE FUNCTION bm.r1_fail_preset_schedule() ");
    try {
      await expect(applyLocationOperationsPreset(runtime, {
        sessionId: ownerSession, locationId: locationA, membershipId: target.membershipId,
        kind: "employee", includeCancel: false, expectedAssignmentVersion: 1, idempotencyKey: randomUUID()
      })).rejects.toThrow(/synthetic final-write failure/u);
      expect(await count()).toBe(0);
    } finally {
      await inspector.query("DROP TRIGGER r1_fail_preset_schedule ON bm.permission_grants");
      await inspector.query("DROP FUNCTION bm.r1_fail_preset_schedule()");
    }

    const concurrent = await addPerson("R1 concurrent target", "employee", locationA);
    const results = await Promise.all([
      applyLocationOperationsPreset(runtime, {
        sessionId: ownerSession, locationId: locationA, membershipId: concurrent.membershipId,
        kind: "employee", includeCancel: false, expectedAssignmentVersion: 1, idempotencyKey: randomUUID()
      }),
      applyLocationOperationsPreset(runtime, {
        sessionId: ownerSession, locationId: locationA, membershipId: concurrent.membershipId,
        kind: "employee", includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID()
      })
    ]);
    expect(results).toHaveLength(2);
    const coherent = await inspector.query<{ feature: string; actions: string[] }>(
      `SELECT feature,actions FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2
        AND location_id=$3 AND operations_preset AND revoked_at IS NULL ORDER BY feature`,
      [tenantId, concurrent.membershipId, locationA]
    );
    expect(coherent.rows).toHaveLength(2);
    expect(coherent.rows.map((row) => row.feature)).toEqual(["operations", "schedules"]);
    expect(required(coherent.rows[0], "Coherent preset did not include operations.").actions.slice(0, 3)).toEqual(["view", "create", "edit"]);
  });
});

describe("R1 database-bounded keyset pagination", () => {
  let publishedScheduleId: string;
  const bulkMembershipIds: string[] = [];

  beforeAll(async () => {
    for (let batch = 0; batch < 20; batch += 1) {
      const bulk = await inspector.query<{ membership_id: string }>(
        `WITH source AS MATERIALIZED (
           SELECT gen_random_uuid() AS user_id, gen_random_uuid() AS membership_id,
                  gen_random_uuid() AS assignment_id, $3::integer+sequence AS sequence
             FROM generate_series(1,100) AS sequence
         ), inserted_users AS (
           INSERT INTO bm_auth.users(id,email,name,email_verified)
           SELECT user_id, 'r1-bulk-'||user_id||'@example.test', 'R1 bulk '||sequence, true FROM source
           RETURNING id
         ), inserted_memberships AS (
           INSERT INTO bm.tenant_memberships
             (tenant_id,id,user_id,role,status,protected_primary,activated_at)
           SELECT $1,membership_id,user_id,'employee','active',false,statement_timestamp()
             FROM source JOIN inserted_users ON inserted_users.id=source.user_id
           RETURNING id
         )
         INSERT INTO bm.employee_location_assignments
           (tenant_id,id,employee_membership_id,location_id,status,active_from,location_role)
         SELECT $1,assignment_id,membership_id,$2,'active','2026-01-01','employee'
           FROM source JOIN inserted_memberships ON inserted_memberships.id=source.membership_id
         RETURNING employee_membership_id AS membership_id`,
        [tenantId, locationA, batch * 100]
      );
      const batchMembershipIds = bulk.rows.map((row) => row.membership_id);
      bulkMembershipIds.push(...batchMembershipIds);
      await inspector.query(
        `INSERT INTO bm.permission_grants
          (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,
           granted_by_membership_id,grant_source,revoked_at,version)
         SELECT $1,gen_random_uuid(),membership_id,$2,'operations',ARRAY['view']::text[],
                ARRAY['operations.*']::text[],false,$3,'owner_delegation',
                CASE WHEN ordinal%2=0 THEN statement_timestamp() ELSE NULL END,
                CASE WHEN ordinal%2=0 THEN 2 ELSE 1 END
           FROM unnest($4::uuid[]) WITH ORDINALITY AS member(membership_id,ordinal)`,
        [tenantId, locationA, ownerMembershipId, batchMembershipIds]
      );
      await inspector.query(
        `INSERT INTO bm.location_shift_templates
          (tenant_id,id,location_id,name,local_start_time,local_end_time,end_day_offset,
           grace_before_seconds,grace_after_seconds,created_by_actor_id)
         SELECT $1,gen_random_uuid(),$2,'R1 template '||($4::integer+sequence),'08:00','16:00',0,900,1800,$3
           FROM generate_series(1,100) AS sequence`,
        [tenantId, locationA, ownerId, batch * 100]
      );
    }

    const snapshotId = randomUUID();
    publishedScheduleId = randomUUID();
    await inspector.query(
      `INSERT INTO bm.schedule_configuration_snapshots
        (tenant_id,id,location_id,timezone,location_version,settings_version,
         grace_before_seconds,grace_after_seconds,created_by_actor_id)
       VALUES ($1,$2,$3,'America/New_York',1,1,900,1800,$4)`,
      [tenantId, snapshotId, locationA, ownerId]
    );
    await inspector.query(
      `INSERT INTO bm.schedule_versions
        (tenant_id,id,location_id,configuration_snapshot_id,label,status,version,
         created_by_actor_id,published_by_actor_id,published_at)
        VALUES ($1,$2,$3,$4,'R1 representative assignment schedule','published',7,$5,$5,statement_timestamp())`,
      [tenantId, publishedScheduleId, locationA, snapshotId, ownerId]
    );
    for (let batch = 0; batch < 20; batch += 1) {
      await inspector.query(
        `INSERT INTO bm.shift_assignments
          (tenant_id,id,location_id,employee_location_assignment_id,schedule_version_id,
           configuration_snapshot_id,local_assignment_date,local_start_at,local_end_at,
           resolved_start_at,resolved_end_at,timezone_snapshot,start_utc_offset_seconds,
           end_utc_offset_seconds,grace_before_seconds,grace_after_seconds,state,version,
           created_by_actor_id,published_by_actor_id)
         SELECT $1,gen_random_uuid(),$2,$3,$4,$5,
                ('2026-01-01'::date+($7::integer+sequence-1))::date,
                ('2026-01-01 08:00'::timestamp+($7::integer+sequence-1)*interval '1 day'),
                ('2026-01-01 16:00'::timestamp+($7::integer+sequence-1)*interval '1 day'),
                ('2026-01-01 13:00Z'::timestamptz+($7::integer+sequence-1)*interval '1 day'),
                ('2026-01-01 21:00Z'::timestamptz+($7::integer+sequence-1)*interval '1 day'),
                'America/New_York',-18000,-18000,900,1800,'published',1,$6,$6
           FROM generate_series(1,100) AS sequence`,
        [tenantId, locationA, employeeAAssignmentId, publishedScheduleId, snapshotId, ownerId, batch * 100]
      );
    }
    await inspector.query("ANALYZE bm.tenant_memberships");
    await inspector.query("ANALYZE bm.employee_location_assignments");
    await inspector.query("ANALYZE bm.permission_grants");
    await inspector.query("ANALYZE bm.location_shift_templates");
    await inspector.query("ANALYZE bm.shift_assignments");
  });

  it("traverses every growing collection in pages of at most 100 without duplicates or omissions", async () => {
    const accessIds = async (collection: "members" | "assignments" | "grants") => {
      const ids: string[] = [];
      let afterId: string | undefined;
      do {
        const page = await pageLocationAccessSetup(runtime, {
          sessionId: ownerSession, locationId: locationA, collection, limit: 100,
          ...(afterId === undefined ? {} : { afterId })
        });
        expect(page.items.length).toBeLessThanOrEqual(100);
        ids.push(...page.items.map((item) => String(item.id)));
        afterId = page.hasMore ? String(required(page.items.at(-1), "Page advertised a missing continuation item.").id) : undefined;
      } while (afterId !== undefined);
      return ids;
    };
    for (const collection of ["members", "assignments", "grants"] as const) {
      const ids = await accessIds(collection);
      expect(ids.length).toBeGreaterThan(100);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toEqual(ids.toSorted());
      const source = collection === "members"
        ? { table: "tenant_memberships", where: "tenant_id=$1 AND status='active' AND role IN ('manager','employee')", values: [tenantId] }
        : { table: collection === "assignments" ? "employee_location_assignments" : "permission_grants",
            where: "tenant_id=$1 AND location_id=$2" + (collection === "grants" ? " AND feature IN ('operations','schedules')" : ""),
            values: [tenantId, locationA] };
      expect(ids).toEqual((await inspector.query<{ id: string }>(
        `SELECT id FROM bm.${source.table} WHERE ${source.where} ORDER BY id`, source.values
      )).rows.map(row => row.id));
    }

    const templateIds: string[] = [];
    let templateAfter: string | undefined;
    do {
      const page = await pageLocationShiftTemplates(runtime, {
        sessionId: ownerSession, locationId: locationA, limit: 100,
        ...(templateAfter === undefined ? {} : { afterId: templateAfter })
      });
      const templatePage = required(page, "Template page was unexpectedly denied.");
      expect(templatePage.items.length).toBeLessThanOrEqual(100);
      templateIds.push(...templatePage.items.map((item) => item.locationShiftTemplateId));
      templateAfter = templatePage.hasMore
        ? required(templatePage.items.at(-1), "Template page advertised a missing continuation item.").locationShiftTemplateId
        : undefined;
    } while (templateAfter !== undefined);
    expect(templateIds.length).toBeGreaterThan(100);
    expect(new Set(templateIds).size).toBe(templateIds.length);
    expect(templateIds).toEqual((await inspector.query<{ id: string }>(
      "SELECT id FROM bm.location_shift_templates WHERE tenant_id=$1 AND location_id=$2 ORDER BY id", [tenantId, locationA]
    )).rows.map(row => row.id));

    const assignmentIds: string[] = [];
    let assignmentAfter: string | undefined;
    do {
      const page = await pageCurrentPublishedScheduleAssignments(runtime, {
        sessionId: ownerSession, locationId: locationA, expectedScheduleId: publishedScheduleId,
        expectedScheduleVersion: 7, limit: 100,
        ...(assignmentAfter === undefined ? {} : { afterId: assignmentAfter })
      });
      const assignmentPage = required(page, "Published assignment page was unexpectedly denied.");
      expect(assignmentPage.items.length).toBeLessThanOrEqual(100);
      assignmentIds.push(...assignmentPage.items.map((item) => item.assignmentId));
      assignmentAfter = assignmentPage.hasMore
        ? required(assignmentPage.items.at(-1), "Assignment page advertised a missing continuation item.").assignmentId
        : undefined;
    } while (assignmentAfter !== undefined);
    expect(assignmentIds).toHaveLength(2000);
    expect(new Set(assignmentIds).size).toBe(2000);
    expect(assignmentIds).toEqual((await inspector.query<{ id: string }>(
      "SELECT id FROM bm.shift_assignments WHERE tenant_id=$1 AND location_id=$2 AND schedule_version_id=$3 AND state='published' ORDER BY id",
      [tenantId, locationA, publishedScheduleId]
    )).rows.map(row => row.id));
    await expect(pageCurrentPublishedScheduleAssignments(runtime, {
      sessionId: ownerSession, locationId: locationA, expectedScheduleId: publishedScheduleId,
      expectedScheduleVersion: 6, limit: 100
    })).rejects.toMatchObject({ code: "BM409" });
  });

  it("uses the intended keyset indexes at representative volume", async () => {
    // Correlated scope must be available to the planner; otherwise unrelated
    // tenant history can make a 2,000-row scope look smaller than one page.
    expect((await inspector.query(
      `SELECT pg_get_statisticsobjdef(s.oid) AS definition, s.stxkind::text[] AS kinds
         FROM pg_statistic_ext s
        WHERE s.stxrelid='bm.shift_assignments'::regclass
          AND s.stxname='shift_assignments_scope_statistics'`
    )).rows).toEqual([{
      definition: "CREATE STATISTICS bm.shift_assignments_scope_statistics (dependencies, mcv) ON tenant_id, location_id, schedule_version_id, state FROM bm.shift_assignments",
      kinds: ["f", "m"]
    }]);
    // 027's unique constraint and the 039/057 indexes share the same ordered
    // scope keys. Verify exact definitions before allowing any of their names.
    expect((await inspector.query(
      `SELECT relation.relname AS index_name, index.indisunique AS unique,
              index.indisvalid AS valid,
              substring(pg_get_indexdef(index.indexrelid) FROM 'USING .*$') AS definition
         FROM pg_index AS index
         JOIN pg_class AS relation ON relation.oid = index.indexrelid
        WHERE index.indexrelid IN (
          'bm.employee_location_assignments_location_keyset_idx'::regclass,
          'bm.employee_location_assignments_tenant_location_id_key'::regclass,
          'bm.employee_location_location_id_bridge_idx'::regclass
        )
        ORDER BY relation.relname`
    )).rows).toEqual([
      { index_name: "employee_location_assignments_location_keyset_idx", unique: false, valid: true,
        definition: "USING btree (tenant_id, location_id, id)" },
      { index_name: "employee_location_assignments_tenant_location_id_key", unique: true, valid: true,
        definition: "USING btree (tenant_id, location_id, id)" },
      { index_name: "employee_location_location_id_bridge_idx", unique: false, valid: true,
        definition: "USING btree (tenant_id, location_id, id)" }
    ]);
    // Both exact unique constraints order IDs within tenant/location. Neither
    // supplies implicit scope beyond its keys. Prove no expressions, predicate,
    // INCLUDE attributes, alternate order or invalid/unready index is accepted.
    const catalogs: unknown[] = [];
    for (const [table, indexName] of [
      ["employee_location_assignments", "employee_location_assignments_tenant_location_id_key"],
      ["shift_assignments", "shift_assignments_tenant_id_location_id_id_key"]
    ] as const) {
      const catalog = (await inspector.query(
        `SELECT ni.nspname AS index_schema, ci.relname AS index_name,
                nt.nspname AS table_schema, ct.relname AS table_name,
                am.amname AS access_method, i.indisunique AS unique,
                i.indisprimary AS primary, i.indisvalid AS valid, i.indisready AS ready,
                i.indnkeyatts AS key_count, i.indnatts AS attribute_count,
                ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,true)
                      FROM generate_series(1,i.indnkeyatts) k) AS ordered_keys,
                ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,true)
                      FROM generate_series(i.indnkeyatts+1,i.indnatts) k) AS include_columns,
                i.indoption::text AS key_options,
                pg_get_expr(i.indexprs,i.indrelid) AS expressions,
                pg_get_expr(i.indpred,i.indrelid) AS predicate,
                pg_get_indexdef(i.indexrelid) AS definition,
                con.conname AS constraint_name, con.contype AS constraint_type,
                con.convalidated AS constraint_validated
           FROM pg_index i
           JOIN pg_class ci ON ci.oid=i.indexrelid
           JOIN pg_namespace ni ON ni.oid=ci.relnamespace
           JOIN pg_class ct ON ct.oid=i.indrelid
           JOIN pg_namespace nt ON nt.oid=ct.relnamespace
           JOIN pg_am am ON am.oid=ci.relam
           JOIN pg_constraint con ON con.conindid=i.indexrelid
            AND con.conrelid=i.indrelid AND con.contype='u'
          WHERE i.indexrelid=$1::regclass`, ["bm." + indexName]
      )).rows;
      catalogs.push(...catalog);
      expect(catalog).toEqual([{
        index_schema: "bm", index_name: indexName,
        table_schema: "bm", table_name: table, access_method: "btree",
        unique: true, primary: false, valid: true, ready: true,
        key_count: 3, attribute_count: 3, ordered_keys: ["tenant_id", "location_id", "id"], include_columns: [],
        key_options: "0 0 0", expressions: null, predicate: null,
        definition: `CREATE UNIQUE INDEX ${indexName} ON bm.${table} USING btree (tenant_id, location_id, id)`,
        constraint_name: indexName,
        constraint_type: "u", constraint_validated: true
      }]);
    }
    // Primary keys (tenant_id,id) are also valid: scope may be a scan Filter
    // provided actual discarded work is bounded. These probes permit no joins.
    const specs = [
      { table: "tenant_memberships", scope: { tenant_id: tenantId },
        indexes: ["tenant_memberships_pkey"] },
      { table: "employee_location_assignments", scope: { tenant_id: tenantId, location_id: locationA },
        indexes: ["employee_location_assignments_pkey", "employee_location_assignments_location_keyset_idx", "employee_location_location_id_bridge_idx", "employee_location_assignments_tenant_location_id_key"] },
      { table: "permission_grants", scope: { tenant_id: tenantId, location_id: locationA },
        indexes: ["permission_grants_pkey", "permission_grants_location_keyset_idx"] },
      { table: "location_shift_templates", scope: { tenant_id: tenantId, location_id: locationA },
        indexes: ["location_shift_templates_pkey", "location_shift_templates_location_keyset_idx"] },
      { table: "shift_assignments", scope: { tenant_id: tenantId, location_id: locationA,
          schedule_version_id: publishedScheduleId, state: "published" },
        indexes: ["shift_assignments_pkey", "shift_assignments_published_schedule_keyset_idx", "shift_assignments_tenant_id_location_id_id_key"] }
    ];
    mkdirSync(resolve(".local/test-evidence"), { recursive: true });
    const directory = mkdtempSync(resolve(".local/test-evidence/keyset-plan-"));
    const evidence: unknown[] = [];
    try {
      for (const spec of specs) {
        const definitions = (await inspector.query<{ name: string; definition: string; valid: boolean }>(
          `SELECT c.relname AS name, pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid AS valid
             FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
            WHERE i.indrelid=$1::regclass AND c.relname=ANY($2::text[]) ORDER BY c.relname`,
          [`bm.${spec.table}`, spec.indexes]
        )).rows;
        expect(definitions).toHaveLength(spec.indexes.length);
        for (const index of definitions) {
          const primary = index.name.endsWith("_pkey");
          const uniqueScope = index.name === "shift_assignments_tenant_id_location_id_id_key"
            || index.name === "employee_location_assignments_tenant_location_id_key";
          const keys = primary ? "tenant_id, id" : uniqueScope ? "tenant_id, location_id, id" : spec.table === "shift_assignments"
            ? "tenant_id, location_id, schedule_version_id, id" : "tenant_id, location_id, id";
          const predicate = primary || uniqueScope ? "" : spec.table === "permission_grants" ? " WHERE (location_id IS NOT NULL)"
            : spec.table === "shift_assignments" ? " WHERE (state = 'published'::text)" : "";
          expect(index).toEqual({ name: index.name, valid: true,
            definition: `CREATE ${primary || uniqueScope ? "UNIQUE " : ""}INDEX ${index.name} ON bm.${spec.table} USING btree (${keys})${predicate}` });
        }
        const entries = Object.entries(spec.scope).filter((entry): entry is [string, string] => entry[1] !== undefined);
        const scope = Object.fromEntries(entries);
        const values = entries.map(([, value]) => value);
        const where = entries.map(([key], n) => `${key}=$${n + 1}`).join(" AND ");
        const boundary = required((await inspector.query<{ id: string }>(
          `SELECT id FROM bm.${spec.table} WHERE ${where} ORDER BY id OFFSET 1900 LIMIT 1`, values
        )).rows[0], "Missing representative boundary").id;
        for (const after of [undefined, boundary]) {
          const sql = `SELECT id FROM bm.${spec.table} WHERE ${where}${after === undefined ? "" : ` AND id>$${values.length + 1}`} ORDER BY id LIMIT 100`;
          const parameters = after === undefined ? values : [...values, after];
          const explain: unknown = required((await inspector.query<{ "QUERY PLAN": unknown }>(
            `EXPLAIN (ANALYZE,BUFFERS,VERBOSE,FORMAT JSON) ${sql}`, parameters
          )).rows[0], "Missing EXPLAIN")["QUERY PLAN"];
          const expectedRows = (await inspector.query(sql, parameters)).rows.length;
          // For 2000-row collections OFFSET 1900 leaves ~100 rows. Grants
          // have a larger tail and must stop at the page. A 2-page work
          // ceiling permits small scope filters, never all-history work.
          const proof = { relation: spec.table, indexes: spec.indexes, scope, limit: 100,
            maxWork: 200, expectedRows,
            ...(spec.table === "shift_assignments" ? { indexPredicates: {
              shift_assignments_published_schedule_keyset_idx: "(state = 'published'::text)"
            } } : {}), ...(after === undefined ? {} : { after }) };
          evidence.push({ sql, parameters, definitions, explain, proof });
          validateKeysetPlan(explain, proof);
        }
      }
    } finally {
      writeFileSync(resolve(directory, "catalogs.json"), JSON.stringify(catalogs, null, 2));
      writeFileSync(resolve(directory, "plans.json"), JSON.stringify(evidence, null, 2));
    }
  });

  it("enforces the hard database page maximum and revoked authority on a later page", async () => {
    expect(() => pageLocationAccessSetup(runtime, {
      sessionId: ownerSession, locationId: locationA, collection: "members", limit: 101
    })).toThrow(/1 through 100/u);
    expect(() => pageLocationShiftTemplates(runtime, {
      sessionId: ownerSession, locationId: locationA, limit: 101
    })).toThrow(/1 through 100/u);
    expect(() => pageCurrentPublishedScheduleAssignments(runtime, {
      sessionId: ownerSession, locationId: locationA, limit: 101
    })).toThrow(/1 through 100/u);
    const scheduleVersion = await inspector.query<{ version: number }>(
      "SELECT version FROM bm.permission_grants WHERE tenant_id=$1 AND id=$2",
      [tenantId, managerSchedulesGrantId]
    );
    await revokePermission(runtime, {
      tenantId, actorUserId: ownerId, grantId: managerSchedulesGrantId,
      expectedVersion: required(scheduleVersion.rows[0], "Manager schedule grant was not found.").version, idempotencyKey: randomUUID()
    });
    await expect(pageLocationShiftTemplates(runtime, {
      sessionId: managerSession, locationId: locationA, limit: 100
    })).resolves.toBeNull();
  });
});
