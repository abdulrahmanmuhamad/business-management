import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createEmployeeLocation,
  createTenantFoundation,
  delegatePermission,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  type DatabasePool
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeBase = process.env.TEST_DATABASE_URL;
const migrationBase = process.env.TEST_MIGRATION_DATABASE_URL;
if (!runtimeBase || !migrationBase) throw new Error("BM-015 creation tests require configured test database URLs.");

const databaseName = `bm015_employee_location_${randomBytes(8).toString("hex")}`;
function databaseUrl(base: string): string {
  const url = new URL(base);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

const source = createDatabasePool(migrationBase);
let migration: DatabasePool;
let runtime: DatabasePool;
let created = false;

beforeAll(async () => {
  expect((await source.query<{ database: string }>("SELECT current_database() AS database")).rows[0]?.database)
    .toBe("bm_test");
  await source.query(`CREATE DATABASE ${databaseName}`);
  created = true;
  migration = createDatabasePool(databaseUrl(migrationBase));
  for (const name of readdirSync("packages/database/migrations").filter((item) => /^\d{3}_.*\.sql$/u.test(item)).sort()) {
    await migration.query(readFileSync(resolve("packages/database/migrations", name), "utf8"));
  }
  runtime = createDatabasePool(databaseUrl(runtimeBase));
});

afterAll(async () => {
  await runtime?.end();
  await migration?.end();
  if (created) {
    await source.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    expect((await source.query("SELECT 1 FROM pg_database WHERE datname=$1", [databaseName])).rowCount).toBe(0);
  }
  await source.end();
});

interface Actor { userId: string; membershipId: string; sessionId: string }
interface TenantFixture { tenantId: string; locationId: string; otherLocationId: string; owner: Actor }

async function session(userId: string, tenantId: string): Promise<string> {
  const id = randomUUID();
  await runtime.query(`INSERT INTO bm_auth.sessions
    (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
  [id, userId, randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""), tenantId]);
  return id;
}

async function tenant(label: string): Promise<TenantFixture> {
  const tenantId = randomUUID(), legalEntityId = randomUUID();
  const locationId = randomUUID(), otherLocationId = randomUUID();
  await createTenantFoundation(runtime, {
    tenantId, legalEntityId, locationId, tenantName: `${label} tenant`, legalEntityName: `${label} entity`,
    locationName: `${label} location`, locationType: "gas_station", timezone: "America/New_York",
    currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
  });
  await migration.query(`INSERT INTO bm.locations
    (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
    VALUES($1,$2,$3,$4,'gas_station','America/New_York','USD',2,'22:00','04:00')`,
  [tenantId, otherLocationId, legalEntityId, `${label} other location`]);
  const userId = await provisionIdentity(runtime, {
    email: `${label}-owner-${randomUUID()}@example.test`, name: `${label} owner`, emailVerified: true
  });
  const membershipId = await provisionTenantPrimaryOwner(runtime, tenantId, userId);
  return { tenantId, locationId, otherLocationId,
    owner: { userId, membershipId, sessionId: await session(userId, tenantId) } };
}

async function member(target: TenantFixture, label: string, role: "manager" | "employee"): Promise<Actor> {
  const userId = await provisionIdentity(runtime, {
    email: `${label}-${randomUUID()}@example.test`, name: label, emailVerified: true
  });
  const membershipId = await addTenantMembership(runtime, {
    tenantId: target.tenantId, actorUserId: target.owner.userId, subjectUserId: userId,
    role, idempotencyKey: randomUUID()
  });
  return { userId, membershipId, sessionId: await session(userId, target.tenantId) };
}

async function delegatedManager(target: TenantFixture, label: string): Promise<Actor> {
  const actor = await member(target, label, "manager");
  await assignLocation(runtime, {
    tenantId: target.tenantId, actorUserId: target.owner.userId, membershipId: actor.membershipId,
    locationId: target.locationId, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
  });
  await delegatePermission(runtime, {
    tenantId: target.tenantId, actorUserId: target.owner.userId, subjectMembershipId: actor.membershipId,
    grant: { locationId: target.locationId, feature: "operations", actions: ["manage_settings"],
      fields: ["operations.*", "payroll"], canDelegate: false }, idempotencyKey: randomUUID()
  });
  return actor;
}

async function effects(tenantId: string) {
  return (await migration.query<{
    relationships: number; commands: number; audit: number; outbox: number;
  }>(`SELECT
    (SELECT count(*)::int FROM bm.employee_location_assignments WHERE tenant_id=$1) relationships,
    (SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1 AND operation='timekeeping.employee_location.create') commands,
    (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1) audit,
    (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1) outbox`, [tenantId])).rows[0];
}

describe("BM-015 employee-location creation capability", () => {
  it("uses the executor-owned fixed command while keeping direct runtime writes denied", async () => {
    const catalog = await migration.query(`SELECT
      pg_get_userbyid(p.proowner) owner,p.prosecdef,p.proconfig,
      has_function_privilege('bm_app',p.oid,'EXECUTE') app_execute,
      has_function_privilege('bm_worker',p.oid,'EXECUTE') worker_execute,
      has_table_privilege('bm_queue_executor','bm.employee_location_assignments','INSERT') executor_insert,
      has_table_privilege('bm_worker','bm.employee_location_assignments','INSERT') worker_insert,
      has_table_privilege('public','bm.employee_location_assignments','INSERT') public_insert
      FROM pg_proc p WHERE p.oid='bm.create_employee_location(uuid,uuid,uuid,uuid,date,text)'::regprocedure`);
    expect(catalog.rows).toEqual([{ owner: "bm_queue_executor", prosecdef: true,
      proconfig: ["search_path=pg_catalog"], app_execute: true, worker_execute: false,
      executor_insert: true, worker_insert: false, public_insert: false }]);

    const client = await runtime.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE bm_app");
      await expect(client.query(`INSERT INTO bm.employee_location_assignments
        (tenant_id,id,employee_membership_id,location_id,status,active_from,location_role)
        VALUES($1,$2,$3,$4,'active','2020-01-01','employee')`,
      [randomUUID(), randomUUID(), randomUUID(), randomUUID()])).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("creates for owners and delegated managers with exact replay and bounded effects", async () => {
    const target = await tenant("authorized");
    const firstSubject = await member(target, "owner-created", "employee");
    const before = await effects(target.tenantId);
    const command = { sessionId: target.owner.sessionId, locationId: target.locationId,
      subjectMembershipId: firstSubject.membershipId, effectiveFrom: "2026-09-01", idempotencyKey: randomUUID() };
    const created = await createEmployeeLocation(runtime, command);
    expect(created).toMatchObject({ tenant_id: target.tenantId, location_id: target.locationId,
      subject_membership_id: firstSubject.membershipId, version: 1, status: "active",
      payroll_state: "configuration_required", employer_workweek_group_id: null });
    expect(await createEmployeeLocation(runtime, command)).toEqual(created);
    await expect(createEmployeeLocation(runtime, { ...command, effectiveFrom: "2026-09-02" }))
      .rejects.toMatchObject({ code: "BM409", conflictKind: "IDEMPOTENCY_CONFLICT" });
    const afterOwner = await effects(target.tenantId);
    expect(afterOwner).toEqual({ relationships: (before?.relationships ?? 0) + 1,
      commands: (before?.commands ?? 0) + 1, audit: before?.audit, outbox: before?.outbox });

    const manager = await delegatedManager(target, "delegated-manager");
    const secondSubject = await member(target, "manager-created", "employee");
    const managerCreated = await createEmployeeLocation(runtime, {
      sessionId: manager.sessionId, locationId: target.locationId,
      subjectMembershipId: secondSubject.membershipId, effectiveFrom: "2026-09-01",
      idempotencyKey: randomUUID()
    });
    expect(managerCreated).toMatchObject({ tenant_id: target.tenantId, location_id: target.locationId,
      subject_membership_id: secondSubject.membershipId, status: "active" });
  });

  it("keeps employee, undelegated manager, other-location and cross-tenant requests nondisclosing", async () => {
    const target = await tenant("denied");
    const other = await tenant("other-tenant");
    const employee = await member(target, "ordinary-employee", "employee");
    const manager = await member(target, "undelegated-manager", "manager");
    const subject = await member(target, "denied-subject", "employee");
    const beforeTarget = await effects(target.tenantId), beforeOther = await effects(other.tenantId);
    const forbiddenAttempts = [
      { sessionId: employee.sessionId, locationId: target.locationId, subjectMembershipId: subject.membershipId },
      { sessionId: manager.sessionId, locationId: target.locationId, subjectMembershipId: subject.membershipId },
      { sessionId: target.owner.sessionId, locationId: target.otherLocationId, subjectMembershipId: other.owner.membershipId }
    ];
    for (const attempt of forbiddenAttempts) {
      await expect(createEmployeeLocation(runtime, { ...attempt, effectiveFrom: "2026-09-01",
        idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(createEmployeeLocation(runtime, {
      sessionId: target.owner.sessionId, locationId: other.locationId,
      subjectMembershipId: subject.membershipId, effectiveFrom: "2026-09-01",
      idempotencyKey: randomUUID()
    })).rejects.toBeDefined();
    expect(await effects(target.tenantId)).toEqual(beforeTarget);
    expect(await effects(other.tenantId)).toEqual(beforeOther);
  });
});
