import { createOwnedDatabasePool as createDatabasePool, endOwnedDatabasePool, awaitOwnedPoolDisconnects } from "../support/owned-database-pool";
import { dropDisposableDatabase } from "../support/disposable-database.mjs";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Socket } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createEmployeeLocation,
  createTenantFoundation,
  delegatePermission,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  type DatabasePool,
  type TenantClient
} from "@bm/database";

const employeeTeardowns: { name: string; run: () => Promise<void> }[] = [];
afterEach(async () => { await runCleanup(employeeTeardowns.splice(0)); }, 60_000);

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

async function runCleanup(stages: readonly { name: string; run: () => Promise<void> }[]): Promise<void> {
  const failures: Error[] = [];
  for (const stage of stages) {
    try { await stage.run(); }
    catch (error) {
      failures.push(new Error(`${stage.name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }));
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "BM-015 employee-location cleanup failed.");
}

async function withCleanup(work: () => Promise<void>, cleanup: () => Promise<void>): Promise<void> {
  const failures: unknown[] = [];
  try { await work(); } catch (error) { failures.push(error); }
  try { await cleanup(); } catch (error) { failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Employee-location operation and cleanup failed.");
}

interface EmployeeLocationBackend {
  pid: number;
  role: string | null;
  backend_type: string | null;
  state: string | null;
  application_name: string | null;
}
async function waitForEmployeeLocationDisconnect(
  name: string, timeoutMs = 3_000,
  onPending: (backends: EmployeeLocationBackend[]) => void | Promise<void> = (backends) => {
    console.info("BM-015 employee-location disconnect pending", { database: name, backends });
  }
): Promise<void> {
  if (!/^bm015_employee_location_[0-9a-f]{16}$/u.test(name)) {
    throw new Error("Not an exact disposable employee-location database.");
  }
  const deadline = performance.now() + timeoutMs;
  let reported = false;
  for (;;) {
    const result = await source.query<EmployeeLocationBackend>(
      `SELECT pid,usename AS role,backend_type,state,left(application_name,80) AS application_name
         FROM pg_stat_activity WHERE datname=$1 ORDER BY pid LIMIT 20`, [name]
    );
    if (result.rows.length === 0) return;
    if (!reported) { reported = true; await onPending(result.rows); }
    if (performance.now() >= deadline) {
      throw new Error(`Exact employee-location database still has backends: ${JSON.stringify(result.rows)}`);
    }
    await delay(Math.min(25, Math.max(1, deadline - performance.now())));
  }
}

async function dropEmployeeLocationDatabase(
  name: string, onPending?: (backends: EmployeeLocationBackend[]) => void | Promise<void>
): Promise<void> {
  await waitForEmployeeLocationDisconnect(name, 3_000, onPending);
  await dropDisposableDatabase(source, name);
}

async function assertEmployeeLocationAbsent(name: string): Promise<void> {
  const remaining = await source.query("SELECT 1 FROM pg_database WHERE datname=$1", [name]);
  if (remaining.rowCount !== 0) throw new Error("Exact employee-location test database remains.");
}

beforeAll(async () => {
  expect((await source.query<{ database: string }>("SELECT current_database() AS database")).rows[0]?.database)
    .toBe("bm_test");
  await source.query(`CREATE DATABASE ${databaseName}`);
  created = true;
  migration = createDatabasePool(databaseUrl(migrationBase));
  // Use the same checksum-protected migration ledger as a fresh application.
  // Customer archives include this ledger; applying raw SQL alone omits it.
  execFileSync(process.execPath, [resolve("packages/database/scripts/migrate.mjs")], {
    env: { ...process.env, MIGRATION_DATABASE_URL: databaseUrl(migrationBase) },
    stdio: "pipe", timeout: 15_000
  });
  runtime = createDatabasePool(databaseUrl(runtimeBase));
});

afterAll(async () => {
  await runCleanup([
    { name: "close runtime pool", run: async () => { if (runtime) await endOwnedDatabasePool(runtime); } },
    { name: "close migration pool", run: async () => { if (migration) await endOwnedDatabasePool(migration); } },
    { name: "drop exact employee-location test database", run: async () => {
      if (created) await dropEmployeeLocationDatabase(databaseName);
    } },
    { name: "verify exact employee-location test database absent", run: async () => {
      if (created) await assertEmployeeLocationAbsent(databaseName);
    } },
    { name: "close source pool", run: async () => { await endOwnedDatabasePool(source); } }
  ]);
}, 60_000);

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
  it("waits for its restricted-role backend after pool end without forcing or targeting another database", async () => {
    const privileges = await source.query<{ rolsuper: boolean; signal: boolean; runtime_member: boolean }>(
      `SELECT rolsuper,pg_has_role(current_user,'pg_signal_backend','MEMBER') AS signal,
              pg_has_role(current_user,$1,'MEMBER') AS runtime_member
         FROM pg_roles WHERE rolname=current_user`, [new URL(runtimeBase).username]
    );
    expect(privileges.rows[0]).toEqual({ rolsuper: false, signal: false, runtime_member: false });
    await expect(waitForEmployeeLocationDisconnect("bm_test", 1)).rejects.toThrow(
      "Not an exact disposable employee-location database."
    );
    const name = `bm015_employee_location_${randomBytes(8).toString("hex")}`;
    const url = new URL(runtimeBase);
    url.pathname = `/${name}`;
    url.searchParams.set("application_name", "bm015_employee_location_disconnect");
    const closing = createDatabasePool(url.toString());
    let stream: Socket | undefined;
    let client: TenantClient | undefined;
    let ended = false, databaseCreated = false;
    await withCleanup(async () => {
      await source.query(`CREATE DATABASE ${name}`); databaseCreated = true;
      client = await closing.connect();
      const diagnostic = await client.query<EmployeeLocationBackend>(
        `SELECT pid,usename AS role,backend_type,state,application_name
           FROM pg_stat_activity WHERE datname=$1 AND pid=pg_backend_pid()`, [name]
      );
      expect(diagnostic.rows[0]).toMatchObject({ role: new URL(runtimeBase).username,
        backend_type: "client backend", application_name: "bm015_employee_location_disconnect" });
      stream = (client as TenantClient & { connection: { stream: Socket } }).connection.stream;
      stream.cork(); client.release(); client = undefined;
      await closing.end(); ended = true;
      expect(closing.totalCount).toBe(0);
      await expect(source.query(`DROP DATABASE ${name} WITH (FORCE)`))
        .rejects.toMatchObject({ code: "42501", message: "permission denied to terminate process" });
      let observed = false;
      await waitForEmployeeLocationDisconnect(name, 3_000, async (backends) => {
        expect(backends).toHaveLength(1);
        expect(backends[0]?.pid).toBe(diagnostic.rows[0]?.pid);
        observed = true;
        stream?.uncork();
        await awaitOwnedPoolDisconnects(closing);
      });
      expect(observed).toBe(true);
      // Successful deletion and absence verification run in the teardown hook.
      expect((await source.query<{ database: string }>("SELECT current_database() AS database")).rows)
        .toEqual([{ database: "bm_test" }]);
    }, async () => {
      employeeTeardowns.push({ name: "disconnect regression disposal", run: async () => {
        stream?.uncork(); client?.release();
        await runCleanup([
          { name: "close regression runtime", run: async () => { if (!ended) await closing.end(); } },
          { name: "await physical disconnect", run: () => awaitOwnedPoolDisconnects(closing) },
          { name: "drop regression database", run: async () => {
            if (databaseCreated) await dropEmployeeLocationDatabase(name);
          } },
          { name: "verify regression database absent", run: async () => { await assertEmployeeLocationAbsent(name); } }
        ]);
      } });
    });
  });

  it("bounds persistent-backend cleanup and retains operation and independent cleanup failures", async () => {
    const name = `bm015_employee_location_${randomBytes(8).toString("hex")}`;
    const url = new URL(runtimeBase); url.pathname = `/${name}`;
    const held = createDatabasePool(url.toString());
    const original = new Error("original employee-location test failure");
    let databaseCreated = false, attempted = false;
    await withCleanup(async () => {
      await source.query(`CREATE DATABASE ${name}`); databaseCreated = true;
      await held.query("SELECT 1");
      const failure = await withCleanup(async () => { throw original; }, async () => { await runCleanup([
        { name: "disconnect wait", run: async () => { await dropEmployeeLocationDatabase(name); } },
        { name: "verify absence", run: async () => { attempted = true; await assertEmployeeLocationAbsent(name); } }
      ]); }).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      const combined = (failure as AggregateError).errors as Error[];
      expect(combined).toHaveLength(2);
      expect(combined[0]).toBe(original);
      const errors = (combined[1] as AggregateError).errors as Error[];
      expect(errors).toHaveLength(2);
      expect(errors[0]?.message).toContain("Exact employee-location database still has backends");
      expect(errors[0]?.cause).toBeInstanceOf(Error);
      expect(errors[1]?.message).toContain("Exact employee-location test database remains");
      expect(attempted).toBe(true);
      expect((await held.query("SELECT 1 AS alive")).rows).toEqual([{ alive: 1 }]);
      expect((await source.query<{ database: string }>("SELECT current_database() AS database")).rows)
        .toEqual([{ database: "bm_test" }]);
    }, async () => {
      employeeTeardowns.push({ name: "retained-client regression disposal", run: async () => {
        await runCleanup([
          { name: "release held backend", run: async () => { await endOwnedDatabasePool(held); } },
          { name: "drop regression database", run: async () => {
            if (databaseCreated) await dropEmployeeLocationDatabase(name);
          } },
          { name: "verify regression database absent", run: async () => { await assertEmployeeLocationAbsent(name); } }
        ]);
      } });
    });
  });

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
