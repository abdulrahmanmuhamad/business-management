import { dropDisposableDatabase } from "../support/disposable-database.mjs";
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, cancelOwnUnscheduledWork,
  correctOwnTimeLog, correctOwnUnscheduledWork, correctTimeLog,
  correctUnscheduledWork, cancelUnscheduledWork, submitUnscheduledWork,
  createOwnTimeLog, createScheduleVersion, createTenantFoundation,
  delegatePermission, getOwnUnscheduledWork, getReviewableUnscheduledWork,
  listLocationTimeLogsBridge, listLocationEmployeeLocationsBridge, listOwnEmployeeLocationsBridge,
  listOwnTimeLogs, listOwnUnscheduledWork, listReviewableUnscheduledWork,
  approveOrExtendSupportGrant, requestSupportGrant,
  provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion,
  reviewUnscheduledWork,
  submitOwnUnscheduledWork, withApplicationTransaction,
  classifyTimekeepingError,
  type DatabasePool, type PublishedAssignmentInput, type TenantClient
} from "@bm/database";
import { clockedWhole } from "../support/own-clock.js";

import { createOwnedDatabasePool, endOwnedDatabasePool, awaitOwnedPoolDisconnects } from "../support/owned-database-pool";

const bridgeTeardowns: { name: string; run: () => Promise<void> }[] = [];
afterEach(async () => { await runCleanup(bridgeTeardowns.splice(0)); }, 60_000);

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testRuntimeUrl = process.env.TEST_DATABASE_URL;
const testMigrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (testRuntimeUrl === undefined || testMigrationUrl === undefined) {
  throw new Error("BM-015 bridge tests require configured disposable test URLs.");
}

const databaseName = `bm015_bridge_${randomBytes(8).toString("hex")}`;
function databaseUrl(base: string): string {
  const url = new URL(base);
  url.pathname = `/${databaseName}`;
  return url.toString();
}
const sourceInspector = createOwnedDatabasePool(testMigrationUrl);
let inspector: DatabasePool | undefined;
let pool: DatabasePool | undefined;
let created = false;

async function runCleanup(stages: readonly { name: string; run: () => Promise<void> }[]): Promise<void> {
  const failures: Error[] = [];
  for (const stage of stages) {
    try { await stage.run(); }
    catch (error) { failures.push(new Error(`${stage.name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })); }
  }
  if (failures.length > 0) throw new AggregateError(failures, "BM-015 bridge cleanup failed.");
}

async function withCleanup(work: () => Promise<void>, cleanup: () => Promise<void>): Promise<void> {
  const failures: unknown[] = [];
  try { await work(); } catch (error) { failures.push(error); }
  try { await cleanup(); } catch (error) { failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Bridge operation and cleanup failed.");
}

interface BridgeBackend {
  pid: number;
  role: string | null;
  backend_type: string | null;
  state: string | null;
  application_name: string | null;
}
async function waitForBridgeDisconnect(
  name: string, timeoutMs = 3_000,
  onPending: (backends: BridgeBackend[]) => void | Promise<void> = (backends) => {
    // Other roles' state/type may be null under CI privileges. Never query SQL text.
    console.info("BM-015 bridge disconnect pending", { database: name, backends });
  }
): Promise<void> {
  if (!/^bm015_bridge_[0-9a-f]{16}$/u.test(name)) throw new Error("Not an exact disposable bridge database.");
  const deadline = performance.now() + timeoutMs;
  let reported = false;
  for (;;) {
    const result = await sourceInspector.query<BridgeBackend>(
      `SELECT pid,usename AS role,backend_type,state,left(application_name,80) AS application_name
         FROM pg_stat_activity WHERE datname=$1 ORDER BY pid LIMIT 20`, [name]
    );
    if (result.rows.length === 0) return;
    if (!reported) { reported = true; await onPending(result.rows); }
    if (performance.now() >= deadline) {
      throw new Error(`Exact bridge database still has backends: ${JSON.stringify(result.rows)}`);
    }
    await delay(Math.min(25, Math.max(1, deadline - performance.now())));
  }
}

async function createBridgeDatabase(name: string): Promise<void> {
  if (!/^bm015_bridge_[0-9a-f]{16}$/u.test(name)) throw new Error("Not an exact disposable bridge database.");
  if ((await sourceInspector.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount !== 0) {
    throw new Error("Generated bridge database already exists; refusing ownership.");
  }
  await sourceInspector.query(`CREATE DATABASE ${name}`);
}

async function dropBridgeDatabase(name: string, onPending?: (backends: BridgeBackend[]) => void | Promise<void>): Promise<void> {
  if (!/^bm015_bridge_[0-9a-f]{16}$/u.test(name)) throw new Error("Not an exact disposable bridge database.");
  const owner = await sourceInspector.query<{ owns: boolean }>(
    "SELECT pg_get_userbyid(datdba)=current_user AS owns FROM pg_database WHERE datname=$1", [name]
  );
  if (owner.rowCount !== 0 && owner.rows[0]?.owns !== true) {
    throw new Error("Bridge database is not owned by the test-admin role.");
  }
  // pg-pool end() drains its client list before the server has finished disconnecting.
  // Observe the exact database becoming empty; never signal an unexplained backend.
  await waitForBridgeDisconnect(name, 3_000, onPending);
  await dropDisposableDatabase(sourceInspector, name);
  await assertBridgeAbsent(name);
}

async function assertBridgeAbsent(name: string): Promise<void> {
  const remaining = await sourceInspector.query("SELECT 1 FROM pg_database WHERE datname=$1", [name]);
  if (remaining.rowCount !== 0) throw new Error("Exact test database remains.");
}

beforeAll(async () => {
  const source = await sourceInspector.query<{ database: string }>("SELECT current_database() AS database");
  if (source.rows[0]?.database !== "bm_test") throw new Error("Bridge test source is not bm_test.");
  await createBridgeDatabase(databaseName);
  created = true;
  const migrationUrl = databaseUrl(testMigrationUrl);
  const migration = spawnSync(process.execPath, ["packages/database/scripts/migrate.mjs"], {
    cwd: process.cwd(), env: { ...process.env, MIGRATION_DATABASE_URL: migrationUrl },
    encoding: "utf8", maxBuffer: 2_000_000
  });
  if (migration.status !== 0) {
    throw new Error(`Fresh 001-039 migration failed: ${migration.stderr || migration.stdout}`);
  }
  inspector = createOwnedDatabasePool(migrationUrl);
  pool = createOwnedDatabasePool(databaseUrl(testRuntimeUrl));
});

afterAll(async () => {
  await runCleanup([
    { name: "close runtime pool", run: async () => { if (pool) await endOwnedDatabasePool(pool); } },
    { name: "close inspector pool", run: async () => { if (inspector) await endOwnedDatabasePool(inspector); } },
    { name: "drop exact bridge test database", run: async () => {
      if (!created) return;
      await dropBridgeDatabase(databaseName);
    } },
    { name: "verify exact bridge test database absent", run: async () => {
      if (created) await assertBridgeAbsent(databaseName);
    } },
    { name: "close source inspector", run: async () => { await endOwnedDatabasePool(sourceInspector); } }
  ]);
}, 60_000);

interface Actor { userId: string; membershipId: string; sessionId: string; employeeLocationId?: string }
interface Fixture { tenantId: string; locationId: string; otherLocationId: string; owner: Actor }
function runtime(): DatabasePool { if (!pool) throw new Error("Bridge runtime pool unavailable."); return pool; }
function migration(): DatabasePool { if (!inspector) throw new Error("Bridge migrator pool unavailable."); return inspector; }

async function identity(label: string): Promise<string> {
  return provisionIdentity(runtime(), {
    email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true
  });
}
async function session(
  userId: string, tenantId: string | null, supportGrantId: string | null = null,
  authMethod: "passkey" | "email_otp" = "passkey"
): Promise<string> {
  const sessionId = randomUUID();
  await runtime().query(
    `INSERT INTO bm_auth.sessions
      (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id,selected_support_grant_id)
     VALUES($1,$2,$3,statement_timestamp()+interval '4 hours',$4,statement_timestamp(),$5,$6)`,
    [sessionId,userId,randomUUID().replaceAll("-",""),authMethod,tenantId,supportGrantId]
  );
  return sessionId;
}
async function fixture(label: string): Promise<Fixture> {
  const tenantId=randomUUID(), legalEntityId=randomUUID(), locationId=randomUUID(), otherLocationId=randomUUID();
  await createTenantFoundation(runtime(), {
    tenantId,legalEntityId,locationId,tenantName:`Synthetic ${label} tenant`,
    legalEntityName:`Synthetic ${label} entity`,locationName:`Synthetic ${label} location`,
    locationType:"gas_station",timezone:"America/New_York",currency:"USD",currencyPrecision:2,
    pncWindowCutoff:"22:00:00",businessDayCutoff:"04:00:00"
  });
  await migration().query(
    `INSERT INTO bm.locations
      (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
       currency_precision,pnc_window_cutoff,business_day_cutoff)
     VALUES($1,$2,$3,$4,'gas_station','America/New_York','USD',2,'22:00','04:00')`,
    [tenantId,otherLocationId,legalEntityId,`Synthetic ${label} other`]
  );
  const userId=await identity(`${label}-owner`);
  const membershipId=await provisionTenantPrimaryOwner(runtime(),tenantId,userId);
  return { tenantId,locationId,otherLocationId,owner:{userId,membershipId,sessionId:await session(userId,tenantId)} };
}
async function employee(target: Fixture, label: string, locationId=target.locationId): Promise<Actor> {
  const userId=await identity(label);
  const membershipId=await addTenantMembership(runtime(), {
    tenantId:target.tenantId,actorUserId:target.owner.userId,subjectUserId:userId,
    role:"employee",idempotencyKey:randomUUID()
  });
  const employeeLocationId=await assignLocation(runtime(), {
    tenantId:target.tenantId,actorUserId:target.owner.userId,membershipId,locationId,
    role:"employee",activeFrom:"2020-01-01",idempotencyKey:randomUUID()
  });
  return {userId,membershipId,employeeLocationId,sessionId:await session(userId,target.tenantId)};
}
async function manager(target: Fixture, label: string): Promise<Actor> {
  const userId=await identity(label);
  const membershipId=await addTenantMembership(runtime(), {
    tenantId:target.tenantId,actorUserId:target.owner.userId,subjectUserId:userId,
    role:"manager",idempotencyKey:randomUUID()
  });
  const employeeLocationId=await assignLocation(runtime(), {
    tenantId:target.tenantId,actorUserId:target.owner.userId,membershipId,
    locationId:target.locationId,role:"manager",activeFrom:"2020-01-01",
    idempotencyKey:randomUUID()
  });
  await delegatePermission(runtime(), {
    tenantId:target.tenantId,actorUserId:target.owner.userId,subjectMembershipId:membershipId,
    grant:{locationId:target.locationId,feature:"operations",actions:["view"],
      fields:["operations.*"],canDelegate:false},idempotencyKey:randomUUID()
  });
  return {userId,membershipId,employeeLocationId,sessionId:await session(userId,target.tenantId)};
}
async function grantOperations(target: Fixture, member: string, locationId=target.locationId): Promise<void> {
  await delegatePermission(runtime(), {
    tenantId:target.tenantId,actorUserId:target.owner.userId,subjectMembershipId:member,
    grant:{locationId,feature:"operations",actions:["view","create","edit","cancel"],
      fields:["operations.*","payroll"],canDelegate:false},idempotencyKey:randomUUID()
  });
  await delegatePermission(runtime(), {
    tenantId:target.tenantId,actorUserId:target.owner.userId,subjectMembershipId:member,
    grant:{locationId,feature:"schedules",actions:["create"],fields:["operations.*"],
      canDelegate:false},idempotencyKey:randomUUID()
  });
}
function requireRelationship(actor: Actor): string {
  if (!actor.employeeLocationId) throw new Error("Fixture relationship missing.");
  return actor.employeeLocationId;
}
async function expectBlocked(waitingPid: number, blockerPid: number): Promise<void> {
  for (let attempt=0;attempt<80;attempt++) {
    const result=await migration().query<{ blockers: number[] }>(
      "SELECT pg_blocking_pids($1) AS blockers",[waitingPid]
    );
    if (result.rows[0]?.blockers.includes(blockerPid)) return;
    await delay(25);
  }
  throw new Error(`Expected database backend ${waitingPid} to block behind ${blockerPid}.`);
}
async function appTransaction(client: TenantClient): Promise<number> {
  await client.query("BEGIN");
  await client.query("SET LOCAL ROLE bm_app");
  const result=await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  if (result.rows[0]?.pid === undefined) throw new Error("Application backend PID missing.");
  return result.rows[0].pid;
}
async function scheduled(target: Fixture, actor: Actor): Promise<string> {
  const relationshipId=requireRelationship(actor);
  const draft=await createScheduleVersion(runtime(), {
    sessionId:target.owner.sessionId,locationId:target.locationId,
    label:`Synthetic bridge schedule ${randomUUID()}`,idempotencyKey:randomUUID()
  });
  const assignment: PublishedAssignmentInput={
    employeeLocationId:relationshipId,localDate:"2026-09-17",
    localStartAt:"2026-09-17T06:00:00",localEndAt:"2026-09-17T18:00:00",
    resolvedStartAt:"2026-09-17T10:00:00Z",resolvedEndAt:"2026-09-17T22:00:00Z",
    startUtcOffsetSeconds:-14400,endUtcOffsetSeconds:-14400,
    responsibilities:["operations"],overlapApproved:false
  };
  const published=await publishScheduleVersion(runtime(), {
    sessionId:target.owner.sessionId,scheduleVersionId:draft.scheduleVersionId,
    expectedScheduleVersion:draft.version,assignments:[assignment],idempotencyKey:randomUUID()
  });
  const id=published.assignmentIds[0];
  if (!id) throw new Error("Published assignment missing.");
  return id;
}

describe("BM-015 Foundation application bridge", () => {
  it("waits for a real restricted-role backend after pool end without forcing it away", async () => {
    const privileges = await sourceInspector.query<{ rolsuper: boolean; signal: boolean; runtime_member: boolean }>(
      `SELECT rolsuper,pg_has_role(current_user,'pg_signal_backend','MEMBER') AS signal,
              pg_has_role(current_user,$1,'MEMBER') AS runtime_member
         FROM pg_roles WHERE rolname=current_user`, [new URL(testRuntimeUrl).username]
    );
    expect(privileges.rows[0]).toEqual({ rolsuper: false, signal: false, runtime_member: false });
    const name = `bm015_bridge_${randomBytes(8).toString("hex")}`;
    const url = new URL(testRuntimeUrl);
    url.pathname = `/${name}`;
    url.searchParams.set("application_name", "bm015_disconnect_regression");
    const closing = createOwnedDatabasePool(url.toString());
    let stream: Socket | undefined;
    let client: TenantClient | undefined;
    let ended = false, databaseCreated = false;
    await withCleanup(async () => {
      await createBridgeDatabase(name); databaseCreated = true;
      client = await closing.connect();
      const diagnostic = await client.query<BridgeBackend>(
        `SELECT pid,usename AS role,backend_type,state,application_name
           FROM pg_stat_activity WHERE datname=$1 AND pid=pg_backend_pid()`, [name]
      );
      expect(diagnostic.rows[0]).toMatchObject({ role: new URL(testRuntimeUrl).username,
        backend_type: "client backend", application_name: "bm015_disconnect_regression" });
      console.info("BM-015 owned disconnect regression", { database: name, backends: diagnostic.rows });
      // Hold only this owned socket's Terminate packet. No sleeps, leaked client,
      // server signals, role changes or production driver modifications.
      stream = (client as TenantClient & { connection: { stream: Socket } }).connection.stream;
      stream.cork(); client.release(); client = undefined;
      await closing.end(); ended = true;
      expect(closing.totalCount).toBe(0);
      await expect(sourceInspector.query(`DROP DATABASE ${name} WITH (FORCE)`))
        .rejects.toMatchObject({ code: "42501", message: "permission denied to terminate process" });
      let observed = false;
      await waitForBridgeDisconnect(name, 3_000, async (backends) => {
        expect(backends).toHaveLength(1);
        expect(backends[0]?.pid).toBe(diagnostic.rows[0]?.pid);
        observed = true;
        stream?.uncork();
        await awaitOwnedPoolDisconnects(closing);
      });
      await awaitOwnedPoolDisconnects(closing);
      expect(observed).toBe(true);
      // Successful deletion and absence verification run in the teardown hook.
    }, async () => {
      bridgeTeardowns.push({ name: "disconnect regression disposal", run: async () => {
        stream?.uncork(); client?.release();
        await runCleanup([
          { name: "close regression runtime", run: async () => { if (!ended) await closing.end(); } },
          { name: "await physical regression disconnect", run: async () => { await awaitOwnedPoolDisconnects(closing); } },
          { name: "drop regression database", run: async () => { if (databaseCreated) await dropBridgeDatabase(name); } },
          { name: "verify regression database absent", run: async () => { await assertBridgeAbsent(name); } }
        ]);
      } });
    });
  });

  it("preserves persistent-backend and independent cleanup failures without dropping the database", async () => {
    const name = `bm015_bridge_${randomBytes(8).toString("hex")}`;
    const url = new URL(testRuntimeUrl); url.pathname = `/${name}`;
    const held = createOwnedDatabasePool(url.toString());
    const original = new Error("original test failure");
    let databaseCreated = false, attempted = false;
    await withCleanup(async () => {
      await createBridgeDatabase(name); databaseCreated = true;
      await held.query("SELECT 1");
      const failure = await withCleanup(async () => { throw original; }, async () => { await runCleanup([
        { name: "disconnect wait", run: async () => { await dropBridgeDatabase(name); } },
        { name: "verify absence", run: async () => { attempted = true; await assertBridgeAbsent(name); } }
      ]); }).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      const combined = (failure as AggregateError).errors as Error[];
      expect(combined).toHaveLength(2);
      expect(combined[0]).toBe(original);
      const errors = (combined[1] as AggregateError).errors as Error[];
      expect(errors).toHaveLength(2);
      expect(errors[0]?.message).toContain("Exact bridge database still has backends");
      expect(errors[0]?.cause).toBeInstanceOf(Error);
      expect(errors[1]?.message).toContain("Exact test database remains");
      expect(attempted).toBe(true);
      expect((await held.query("SELECT 1 AS alive")).rows).toEqual([{ alive: 1 }]);
    }, async () => {
      bridgeTeardowns.push({ name: "retained-client regression disposal", run: async () => {
        await runCleanup([
          { name: "release held backend", run: async () => { await endOwnedDatabasePool(held); } },
          { name: "drop regression database", run: async () => { if (databaseCreated) await dropBridgeDatabase(name); } },
          { name: "verify regression database absent", run: async () => { await assertBridgeAbsent(name); } }
        ]);
      } });
    });
  });

  it("rejects protected names and existing databases without assuming ownership", async () => {
    await expect(dropBridgeDatabase("bm_test")).rejects.toThrow("Not an exact disposable bridge database.");
    const name = `bm015_bridge_${randomBytes(8).toString("hex")}`;
    let owned = false;
    await withCleanup(async () => {
      await createBridgeDatabase(name); owned = true;
      await expect(createBridgeDatabase(name)).rejects.toThrow("Generated bridge database already exists; refusing ownership.");
      expect((await sourceInspector.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount).toBe(1);
      expect((await sourceInspector.query("SELECT 1 FROM pg_database WHERE datname='bm_test'")).rowCount).toBe(1);
    }, async () => {
      bridgeTeardowns.push({ name: "protected-name regression disposal", run: async () => { if (owned) await dropBridgeDatabase(name); } });
    });
  });

  it("keeps bridge capabilities executor-owned and private metadata inaccessible", async () => {
    const functions=await migration().query<{
      proname: string; owner: string; definer: boolean; search_path: string[] | null;
      app_execute: boolean; worker_execute: boolean; public_execute: boolean;
    }>(`SELECT procedure.proname,pg_get_userbyid(procedure.proowner) AS owner,
             procedure.prosecdef AS definer,procedure.proconfig AS search_path,
             has_function_privilege('bm_app',procedure.oid,'EXECUTE') AS app_execute,
             has_function_privilege('bm_worker',procedure.oid,'EXECUTE') AS worker_execute,
             EXISTS (SELECT 1 FROM aclexplode(COALESCE(procedure.proacl,
               acldefault('f',procedure.proowner))) AS acl
               WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE') AS public_execute
        FROM pg_proc AS procedure
        JOIN pg_namespace AS namespace ON namespace.oid=procedure.pronamespace
       WHERE namespace.nspname='bm' AND procedure.proname IN
         ('create_own_time_log','correct_own_time_log','submit_own_unscheduled_work',
          'correct_own_unscheduled_work','cancel_own_unscheduled_work',
          'get_unscheduled_work_detail','list_time_logs_bridge','list_unscheduled_work_bridge',
          'list_employee_locations_bridge','list_timekeeping_bridge','seal_timekeeping_continuation')`);
    expect(functions.rows).toHaveLength(11);
    for (const row of functions.rows) {
      expect(row.owner).toBe("bm_queue_executor");
      expect(row.definer).toBe(true);
      expect(row.search_path).toContain("search_path=pg_catalog");
      expect(row.worker_execute).toBe(false);
      expect(row.public_execute).toBe(false);
      expect(row.app_execute).toBe(!["list_timekeeping_bridge","seal_timekeeping_continuation"].includes(row.proname));
    }
    const tables=await migration().query<{
      relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean; app_select: boolean;
    }>(`SELECT class.relname,class.relrowsecurity,class.relforcerowsecurity,
             has_table_privilege('bm_app',class.oid,'SELECT') AS app_select
        FROM pg_class AS class
        JOIN pg_namespace AS namespace ON namespace.oid=class.relnamespace
       WHERE namespace.nspname='bm' AND class.relname IN
         ('timekeeping_list_fences','timekeeping_cursor_secret')`);
    expect(tables.rows).toHaveLength(2);
    for (const row of tables.rows) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.relforcerowsecurity).toBe(true);
      expect(row.app_select).toBe(false);
    }
    const raw=await withApplicationTransaction(runtime(),async (client) => {
      try { await client.query("SELECT * FROM bm.timekeeping_list_fences LIMIT 1"); }
      catch (error) { return error; }
      throw new Error("Direct metadata read unexpectedly succeeded.");
    }).catch((error: unknown) => error);
    expect(raw).toMatchObject({code:"42501"});
    expect(classifyTimekeepingError(raw)).toBeUndefined();
    const workerBase=process.env.TEST_WORKER_DATABASE_URL;
    if (!workerBase) throw new Error("Bridge ACL proof requires TEST_WORKER_DATABASE_URL.");
    const worker=createOwnedDatabasePool(databaseUrl(workerBase));
    await withCleanup(async () => {
      const denied=await getOwnUnscheduledWork(worker,{
        sessionId:randomUUID(),exceptionId:randomUUID()
      }).then(()=>null,(error:unknown)=>error);
      expect(denied).toMatchObject({code:"42501"});
      expect(classifyTimekeepingError(denied)).toBeUndefined();
    }, async () => { await endOwnedDatabasePool(worker); });
  });
  it("enforces exact-ID personal time-log correction and replays one logical command", async () => {
    const target=await fixture("bridge-log");
    const alice=await employee(target,"bridge-alice");
    const bob=await employee(target,"bridge-bob");
    await grantOperations(target,alice.membershipId);
    const shiftAssignmentId=await scheduled(target,alice);
    await clockedWhole(migration(),shiftAssignmentId);
    const createKey=randomUUID();
    const creation={sessionId:alice.sessionId,employeeLocationId:requireRelationship(alice),
      shiftAssignmentId,startsAt:"2026-09-17T11:00:00Z",endsAt:"2026-09-17T15:00:00Z",
      breaks:[],idempotencyKey:createKey};
    const log=await createOwnTimeLog(runtime(),creation);
    expect(log.subject_membership_id).toBe(alice.membershipId);
    expect((await createOwnTimeLog(runtime(),creation)).id).toBe(log.id);
    const correction={sessionId:alice.sessionId,timeLogId:log.id,expectedVersion:1,
      startsAt:"2026-09-17T11:15:00Z",endsAt:"2026-09-17T15:15:00Z",
      breaks:[],idempotencyKey:randomUUID()};
    await expect(correctOwnTimeLog(runtime(),{...correction,sessionId:bob.sessionId}))
      .rejects.toMatchObject({code:"FORBIDDEN"});
    const receipt=await correctOwnTimeLog(runtime(),correction);
    expect(receipt.version).toBe(2);
    expect(await correctOwnTimeLog(runtime(),correction)).toEqual(receipt);
    await expect(correctOwnTimeLog(runtime(),{...correction,endsAt:"2026-09-17T15:16:00Z"}))
      .rejects.toMatchObject({code:"BM409",conflictKind:"IDEMPOTENCY_CONFLICT"});
    const generalReplay=await correctTimeLog(runtime(),{...correction,locationId:target.locationId});
    expect(generalReplay).toEqual(receipt);
    const generalFirst={...correction,locationId:target.locationId,expectedVersion:2,
      startsAt:"2026-09-17T11:20:00Z",endsAt:"2026-09-17T15:20:00Z",
      idempotencyKey:randomUUID()};
    const generalResult=await correctTimeLog(runtime(),generalFirst);
    expect(await correctOwnTimeLog(runtime(),generalFirst)).toEqual(generalResult);
    const ownerGeneral={...generalFirst,sessionId:target.owner.sessionId,expectedVersion:3,
      startsAt:"2026-09-17T11:25:00Z",endsAt:"2026-09-17T15:25:00Z",
      idempotencyKey:randomUUID()};
    const ownerResult=await correctTimeLog(runtime(),ownerGeneral);
    expect(ownerResult.version).toBe(4);
    await expect(correctOwnTimeLog(runtime(),ownerGeneral))
      .rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await correctOwnTimeLog(runtime(),correction)).toEqual(receipt);
    await expect(correctOwnTimeLog(runtime(),{
      ...correction,timeLogId:randomUUID(),idempotencyKey:randomUUID()
    })).rejects.toMatchObject({code:"FORBIDDEN"});
    const revisions=await migration().query<{ count: string }>(
      "SELECT count(*)::text AS count FROM bm.time_log_revisions WHERE tenant_id=$1 AND time_log_id=$2",
      [target.tenantId,log.id]
    );
    expect(revisions.rows[0]?.count).toBe("4");
    await migration().query(
      `UPDATE bm.permission_grants
          SET revoked_at=transaction_timestamp(),version=version+1
        WHERE tenant_id=$1 AND membership_id=$2 AND feature='operations' AND revoked_at IS NULL`,
      [target.tenantId,alice.membershipId]
    );
    // Migration 094 retains own correction/replay after Operations grant loss.
    expect(await correctOwnTimeLog(runtime(),correction)).toEqual(receipt);
    const retainedCorrection={...generalFirst,expectedVersion:4,idempotencyKey:randomUUID()};
    const retainedReceipt=await correctOwnTimeLog(runtime(),retainedCorrection);
    expect(retainedReceipt.version).toBe(5);
    expect(await correctOwnTimeLog(runtime(),retainedCorrection)).toEqual(retainedReceipt);
    await migration().query(
      "UPDATE bm.tenant_memberships SET status='suspended',version=version+1 WHERE tenant_id=$1 AND id=$2",
      [target.tenantId,alice.membershipId]
    );
    await expect(correctOwnTimeLog(runtime(),retainedCorrection))
      .rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(correctOwnTimeLog(runtime(),{
      ...retainedCorrection,expectedVersion:5,idempotencyKey:randomUUID()
    })).rejects.toMatchObject({code:"FORBIDDEN"});
    expect((await migration().query<{count:string}>(
      "SELECT count(*)::text AS count FROM bm.time_log_revisions WHERE tenant_id=$1 AND time_log_id=$2",
      [target.tenantId,log.id]
    )).rows[0]?.count).toBe("5");
  });

  it("enforces personal unscheduled submit, correction, cancellation, detail, and replay", async () => {
    const target=await fixture("bridge-unscheduled");
    const alice=await employee(target,"bridge-exception-alice");
    const bob=await employee(target,"bridge-exception-bob");
    const entry={sessionId:alice.sessionId,employeeLocationId:requireRelationship(alice),
      startsAt:"2026-09-17T11:00:00Z",endsAt:"2026-09-17T15:00:00Z",
      breaks:[],reason:"Extra work",idempotencyKey:randomUUID()};
    const exception=await submitOwnUnscheduledWork(runtime(),entry);
    expect(exception.subject_membership_id).toBe(alice.membershipId);
    expect(exception.state).toBe("pending");
    expect((await submitOwnUnscheduledWork(runtime(),entry)).id).toBe(exception.id);
    await expect(submitOwnUnscheduledWork(runtime(),{
      ...entry,sessionId:bob.sessionId,idempotencyKey:randomUUID()
    })).rejects.toMatchObject({code:"FORBIDDEN"});
    expect((await getOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,exceptionId:exception.id
    }))?.id).toBe(exception.id);
    expect(await getOwnUnscheduledWork(runtime(),{
      sessionId:bob.sessionId,exceptionId:exception.id
    })).toBeNull();
    expect((await getReviewableUnscheduledWork(runtime(),{
      sessionId:target.owner.sessionId,exceptionId:exception.id
    }))?.id).toBe(exception.id);
    const correction={sessionId:alice.sessionId,exceptionId:exception.id,expectedVersion:1,
      startsAt:"2026-09-17T11:30:00Z",endsAt:"2026-09-17T15:30:00Z",
      breaks:[],reason:"Corrected interval",idempotencyKey:randomUUID()};
    const corrected=await correctOwnUnscheduledWork(runtime(),correction);
    expect(corrected.version).toBe(2);
    expect(await correctOwnUnscheduledWork(runtime(),correction)).toEqual(corrected);
    expect(await correctUnscheduledWork(runtime(),correction)).toEqual(corrected);
    await expect(correctOwnUnscheduledWork(runtime(),{
      ...correction,reason:"Different reason"
    })).rejects.toMatchObject({code:"BM409",conflictKind:"IDEMPOTENCY_CONFLICT"});
    await expect(correctOwnUnscheduledWork(runtime(),{
      ...correction,sessionId:target.owner.sessionId,idempotencyKey:randomUUID()
    })).rejects.toMatchObject({code:"FORBIDDEN"});
    const cancellation={sessionId:alice.sessionId,exceptionId:exception.id,
      expectedVersion:2,notes:"Withdrawn",idempotencyKey:randomUUID()};
    const cancelled=await cancelOwnUnscheduledWork(runtime(),cancellation);
    expect(cancelled.status).toBe("cancelled");
    expect(await cancelOwnUnscheduledWork(runtime(),cancellation)).toEqual(cancelled);
    expect(await cancelUnscheduledWork(runtime(),cancellation)).toEqual(cancelled);
    expect(await correctOwnUnscheduledWork(runtime(),correction)).toEqual(corrected);
    const rows=await migration().query<{ count: string }>(
      "SELECT count(*)::text AS count FROM bm.unscheduled_work_revisions WHERE tenant_id=$1 AND unscheduled_work_id=$2",
      [target.tenantId,exception.id]
    );
    expect(rows.rows[0]?.count).toBe("3");
    const ownerOrigin=await submitUnscheduledWork(runtime(),{
      sessionId:target.owner.sessionId,locationId:target.locationId,
      employeeLocationId:requireRelationship(alice),startsAt:entry.startsAt,
      endsAt:entry.endsAt,breaks:[],reason:"Owner submitted for employee",
      idempotencyKey:randomUUID()
    });
    await expect(correctOwnUnscheduledWork(runtime(),{
      ...correction,exceptionId:ownerOrigin.id,idempotencyKey:randomUUID()
    })).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(cancelOwnUnscheduledWork(runtime(),{
      ...cancellation,exceptionId:ownerOrigin.id,expectedVersion:1,idempotencyKey:randomUUID()
    })).rejects.toMatchObject({code:"FORBIDDEN"});
    await migration().query(
      "UPDATE bm.tenant_memberships SET status='suspended',version=version+1 WHERE tenant_id=$1 AND id=$2",
      [target.tenantId,alice.membershipId]
    );
    await expect(correctOwnUnscheduledWork(runtime(),correction))
      .rejects.toMatchObject({code:"FORBIDDEN"});
  });

  it("retains the authorized manager correction path while blocking manager personal crossover", async () => {
    const target=await fixture("bridge-manager");
    const alice=await employee(target,"bridge-manager-subject");
    await grantOperations(target,alice.membershipId);
    const reviewer=await manager(target,"bridge-manager-actor");
    await delegatePermission(runtime(),{
      tenantId:target.tenantId,actorUserId:target.owner.userId,
      subjectMembershipId:reviewer.membershipId,
      grant:{locationId:target.locationId,feature:"operations",actions:["edit"],
        fields:["operations.*"],canDelegate:false},idempotencyKey:randomUUID()
    });
    const shiftAssignmentId=await scheduled(target,alice);
    await clockedWhole(migration(),shiftAssignmentId);
    const log=await createOwnTimeLog(runtime(),{
      sessionId:alice.sessionId,employeeLocationId:requireRelationship(alice),shiftAssignmentId,
      startsAt:"2026-09-17T11:00:00Z",endsAt:"2026-09-17T15:00:00Z",
      breaks:[],idempotencyKey:randomUUID()
    });
    const input={sessionId:reviewer.sessionId,locationId:target.locationId,
      timeLogId:log.id,expectedVersion:1,startsAt:"2026-09-17T11:15:00Z",
      endsAt:"2026-09-17T15:15:00Z",breaks:[],idempotencyKey:randomUUID()};
    expect((await correctTimeLog(runtime(),input)).version).toBe(2);
    await expect(correctOwnTimeLog(runtime(),input)).rejects.toMatchObject({code:"FORBIDDEN"});
  });

  it("uses stable IDs and rejects a changed fence on continuation", async () => {
    const target=await fixture("bridge-list");
    const alice=await employee(target,"bridge-list-alice");
    for (let index=0;index<3;index++) {
      await submitOwnUnscheduledWork(runtime(),{
        sessionId:alice.sessionId,employeeLocationId:requireRelationship(alice),
        startsAt:"2026-09-17T11:00:00Z",endsAt:"2026-09-17T15:00:00Z",
        breaks:[],reason:`Extra work ${index}`,idempotencyKey:randomUUID()
      });
    }
    const first=await listOwnUnscheduledWork(runtime(),{sessionId:alice.sessionId,limit:1});
    expect(first.items).toHaveLength(1);
    expect(first.continuation).not.toBeNull();
    if (!first.continuation) throw new Error("Continuation missing.");
    const second=await listOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,limit:1,continuation:first.continuation
    });
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
    const ownLocations=await listOwnEmployeeLocationsBridge(runtime(),{
      sessionId:alice.sessionId,limit:1
    });
    expect(ownLocations.items[0]?.id).toBe(alice.employeeLocationId);
    await submitOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,employeeLocationId:requireRelationship(alice),
      startsAt:"2026-09-17T11:00:00Z",endsAt:"2026-09-17T15:00:00Z",
      breaks:[],reason:"Later insert",idempotencyKey:randomUUID()
    });
    await expect(listOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,limit:1,continuation:first.continuation
    })).rejects.toMatchObject({code:"BM409",conflictKind:"STATE_CONFLICT"});
  });

  it("fences employee-location pages when a relationship changes", async () => {
    const target=await fixture("bridge-relationships");
    expect(await listOwnEmployeeLocationsBridge(runtime(),{
      sessionId:target.owner.sessionId,limit:100
    })).toEqual({items:[],continuation:null});
    const alice=await employee(target,"bridge-relationships-alice");
    const otherId=await assignLocation(runtime(),{
      tenantId:target.tenantId,actorUserId:target.owner.userId,
      membershipId:alice.membershipId,locationId:target.otherLocationId,
      role:"employee",activeFrom:"2020-01-01",idempotencyKey:randomUUID()
    });
    const first=await listOwnEmployeeLocationsBridge(runtime(),{sessionId:alice.sessionId,limit:1});
    expect(first.items).toHaveLength(1);
    if (!first.continuation) throw new Error("Relationship continuation missing.");
    const second=await listOwnEmployeeLocationsBridge(runtime(),{
      sessionId:alice.sessionId,limit:1,continuation:first.continuation
    });
    expect(second.items).toHaveLength(1);
    expect(second.continuation).toBeNull();
    expect([first.items[0]?.id,second.items[0]?.id].sort())
      .toEqual([alice.employeeLocationId,otherId].sort());
    const location=await listLocationEmployeeLocationsBridge(runtime(),{
      sessionId:target.owner.sessionId,locationId:target.locationId,limit:100
    });
    expect(location?.items.map((item)=>item.id)).toEqual([alice.employeeLocationId]);
    await migration().query(
      "UPDATE bm.employee_location_assignments SET status='inactive',version=version+1 WHERE tenant_id=$1 AND id=$2",
      [target.tenantId,otherId]
    );
    await expect(listOwnEmployeeLocationsBridge(runtime(),{
      sessionId:alice.sessionId,limit:1,continuation:first.continuation
    })).rejects.toMatchObject({code:"BM409",conflictKind:"STATE_CONFLICT"});
  });

  it("invalidates traversals across approval, re-review, reapproval, and cancellation", async () => {
    const target=await fixture("bridge-review-fence");
    const alice=await employee(target,"bridge-review-fence-alice");
    const entries=[];
    for (let index=0;index<2;index++) {
      entries.push(await submitOwnUnscheduledWork(runtime(),{
        sessionId:alice.sessionId,employeeLocationId:requireRelationship(alice),
        startsAt:"2026-09-17T11:00:00Z",endsAt:"2026-09-17T15:00:00Z",
        breaks:[],reason:`Extra work ${index}`,idempotencyKey:randomUUID()
      }));
    }
    const subject=entries[0];
    if (!subject) throw new Error("Exception missing.");
    const page=async () => {
      const result=await listOwnUnscheduledWork(runtime(),{sessionId:alice.sessionId,limit:1});
      if (!result.continuation) throw new Error("Continuation missing.");
      return result.continuation;
    };
    const staleAfterApproval=await page();
    const approved=await reviewUnscheduledWork(runtime(),{
      sessionId:target.owner.sessionId,exceptionId:subject.id,expectedVersion:1,
      decision:"approve",idempotencyKey:randomUUID()
    });
    expect(approved.state).toBe("approved");
    expect(approved.approved_time_log_id).not.toBeNull();
    await expect(listOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,limit:1,continuation:staleAfterApproval
    })).rejects.toMatchObject({code:"BM409",conflictKind:"STATE_CONFLICT"});
    const staleAfterCorrection=await page();
    const corrected=await correctOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,exceptionId:subject.id,expectedVersion:2,
      startsAt:"2026-09-17T11:15:00Z",endsAt:"2026-09-17T15:15:00Z",
      breaks:[],reason:"Corrected extra work",idempotencyKey:randomUUID()
    });
    expect(corrected.state).toBe("pending");
    expect(corrected.approved_time_log_id).toBe(approved.approved_time_log_id);
    expect(corrected.created_at).toBe(subject.created_at);
    expect(corrected.editable_until).toBe(subject.editable_until);
    expect(corrected.grants_live_access).toBe(false);
    const suspended=await migration().query<{current_state:string}>(
      "SELECT current_state FROM bm.time_logs WHERE tenant_id=$1 AND id=$2",
      [target.tenantId,approved.approved_time_log_id]
    );
    expect(suspended.rows[0]?.current_state).toBe("cancelled");
    await expect(listOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,limit:1,continuation:staleAfterCorrection
    })).rejects.toMatchObject({code:"BM409",conflictKind:"STATE_CONFLICT"});
    const staleAfterReapproval=await page();
    const reapproved=await reviewUnscheduledWork(runtime(),{
      sessionId:target.owner.sessionId,exceptionId:subject.id,expectedVersion:3,
      decision:"approve",idempotencyKey:randomUUID()
    });
    expect(reapproved.approved_time_log_id).toBe(approved.approved_time_log_id);
    expect((await migration().query<{current_state:string}>(
      "SELECT current_state FROM bm.time_logs WHERE tenant_id=$1 AND id=$2",
      [target.tenantId,approved.approved_time_log_id]
    )).rows[0]?.current_state).toBe("active");
    await expect(listOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,limit:1,continuation:staleAfterReapproval
    })).rejects.toMatchObject({code:"BM409",conflictKind:"STATE_CONFLICT"});
    const staleAfterCancel=await page();
    const cancelled=await cancelOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,exceptionId:subject.id,expectedVersion:4,
      idempotencyKey:randomUUID()
    });
    expect(cancelled.status).toBe("cancelled");
    await expect(listOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,limit:1,continuation:staleAfterCancel
    })).rejects.toMatchObject({code:"BM409",conflictKind:"STATE_CONFLICT"});
  });

  it("paginates own and location time logs by immutable ID despite equal start times", async () => {
    const target=await fixture("bridge-log-pages");
    const alice=await employee(target,"bridge-log-pages-alice");
    await grantOperations(target,alice.membershipId);
    const shiftAssignmentId=await scheduled(target,alice);
    await clockedWhole(migration(),shiftAssignmentId);
    const logs=[];
    for (let index=0;index<3;index++) {
      logs.push(await createOwnTimeLog(runtime(),{
        sessionId:alice.sessionId,employeeLocationId:requireRelationship(alice),shiftAssignmentId,
        startsAt:"2026-09-17T11:00:00Z",endsAt:"2026-09-17T15:00:00Z",
        breaks:[],notes:`Log ${index}`,idempotencyKey:randomUUID()
      }));
    }
    const seen: string[]=[];
    let continuation: Awaited<ReturnType<typeof listOwnTimeLogs>>["continuation"] | undefined;
    do {
      const page=await listOwnTimeLogs(runtime(),{
        sessionId:alice.sessionId,limit:1,continuation:continuation ?? undefined
      });
      seen.push(...page.items.map((item)=>item.id));
      continuation=page.continuation;
    } while (continuation);
    expect(seen).toEqual(logs.map((item)=>item.id).sort());
    const locationPage=await listLocationTimeLogsBridge(runtime(),{
      sessionId:target.owner.sessionId,locationId:target.locationId,limit:100
    });
    expect(locationPage?.items.map((item)=>item.id)).toEqual(seen);
    const first=await listOwnTimeLogs(runtime(),{sessionId:alice.sessionId,limit:1});
    expect(first.continuation).not.toBeNull();
    if (!first.continuation) throw new Error("Continuation missing.");
    const firstLog=logs[0];
    if (!firstLog) throw new Error("First log missing.");
    await correctOwnTimeLog(runtime(),{
      sessionId:alice.sessionId,timeLogId:firstLog.id,expectedVersion:1,
      startsAt:"2026-09-17T11:15:00Z",endsAt:"2026-09-17T15:15:00Z",
      breaks:[],idempotencyKey:randomUUID()
    });
    await expect(listOwnTimeLogs(runtime(),{
      sessionId:alice.sessionId,limit:1,continuation:first.continuation
    })).rejects.toMatchObject({code:"BM409",conflictKind:"STATE_CONFLICT"});
  });

  it("reads an exact exception beyond page one without payroll view and hides inaccessible IDs", async () => {
    const target=await fixture("bridge-detail");
    const alice=await employee(target,"bridge-detail-alice");
    const bob=await employee(target,"bridge-detail-bob",target.otherLocationId);
    const reviewer=await manager(target,"bridge-detail-manager");
    const records=[];
    for (let index=0;index<51;index++) {
      records.push(await submitOwnUnscheduledWork(runtime(),{
        sessionId:alice.sessionId,employeeLocationId:requireRelationship(alice),
        startsAt:"2026-09-17T11:00:00Z",endsAt:"2026-09-17T15:00:00Z",
        breaks:[],reason:`Work ${index}`,idempotencyKey:randomUUID()
      }));
    }
    const otherLocationRecord=await submitOwnUnscheduledWork(runtime(),{
      sessionId:bob.sessionId,employeeLocationId:requireRelationship(bob),
      startsAt:"2026-09-17T11:00:00Z",endsAt:"2026-09-17T15:00:00Z",
      breaks:[],reason:"Other location work",idempotencyKey:randomUUID()
    });
    const first=await listOwnUnscheduledWork(runtime(),{sessionId:alice.sessionId});
    expect(first.items).toHaveLength(50);
    const reviewPage=await listReviewableUnscheduledWork(runtime(),{
      sessionId:reviewer.sessionId,limit:100
    });
    expect(reviewPage.items).toHaveLength(51);
    expect(reviewPage.items.map((item)=>item.id)).toEqual(records.map((item)=>item.id).sort());
    expect(await getReviewableUnscheduledWork(runtime(),{
      sessionId:reviewer.sessionId,exceptionId:otherLocationRecord.id
    })).toBeNull();
    if (!first.continuation) throw new Error("Expected the 51st item to need continuation.");
    await expect(listOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,continuation:{...first.continuation,after:randomUUID()}
    })).rejects.toMatchObject({code:"BM409",conflictKind:"STATE_CONFLICT"});
    await expect(listOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,limit:1,continuation:first.continuation
    })).rejects.toMatchObject({code:"BM409",conflictKind:"STATE_CONFLICT"});
    const beyond=records.find((record)=>!first.items.some((item)=>item.id===record.id));
    if (!beyond) throw new Error("No record beyond first page.");
    const exactPlan=await migration().query<{"QUERY PLAN": [{Plan: unknown}]}>(
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT id FROM bm.unscheduled_work WHERE tenant_id=$1 AND id=$2",
      [target.tenantId,beyond.id]
    );
    const firstPlan=await migration().query<{"QUERY PLAN": [{Plan: unknown}]}>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
       SELECT id FROM bm.unscheduled_work
        WHERE tenant_id=$1 AND subject_membership_id=$2 ORDER BY id LIMIT 50`,
      [target.tenantId,alice.membershipId]
    );
    const nextPlan=await migration().query<{"QUERY PLAN": [{Plan: unknown}]}>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
       SELECT id FROM bm.unscheduled_work
        WHERE tenant_id=$1 AND subject_membership_id=$2 AND id>$3 ORDER BY id LIMIT 50`,
      [target.tenantId,alice.membershipId,first.items.at(-1)?.id]
    );
    expect(JSON.stringify(exactPlan.rows[0]?.["QUERY PLAN"][0]?.Plan)).toContain("Index");
    expect(JSON.stringify(firstPlan.rows[0]?.["QUERY PLAN"][0]?.Plan)).toContain("Index");
    expect(JSON.stringify(nextPlan.rows[0]?.["QUERY PLAN"][0]?.Plan)).toContain("Index");
    expect((await getOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,exceptionId:beyond.id
    }))?.id).toBe(beyond.id);
    expect((await getReviewableUnscheduledWork(runtime(),{
      sessionId:reviewer.sessionId,exceptionId:beyond.id
    }))?.id).toBe(beyond.id);
    const unknown=randomUUID();
    expect(await getOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,exceptionId:unknown
    })).toBeNull();
    expect(await getOwnUnscheduledWork(runtime(),{
      sessionId:bob.sessionId,exceptionId:beyond.id
    })).toBeNull();
    expect(await getReviewableUnscheduledWork(runtime(),{
      sessionId:bob.sessionId,exceptionId:beyond.id
    })).toBeNull();
    const secondTenant=await fixture("bridge-detail-foreign");
    expect(await getReviewableUnscheduledWork(runtime(),{
      sessionId:secondTenant.owner.sessionId,exceptionId:beyond.id
    })).toBeNull();
    await migration().query(
      "UPDATE bm.employee_location_assignments SET status='inactive',version=version+1 WHERE tenant_id=$1 AND id=$2",
      [target.tenantId,alice.employeeLocationId]
    );
    expect(await getOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,exceptionId:beyond.id
    })).toMatchObject({id:beyond.id,subject_membership_id:alice.membershipId,grants_live_access:false});
    expect(await getOwnUnscheduledWork(runtime(),{
      sessionId:bob.sessionId,exceptionId:beyond.id
    })).toBeNull();
    const reviewFirst=await listReviewableUnscheduledWork(runtime(),{
      sessionId:reviewer.sessionId,limit:1
    });
    if (!reviewFirst.continuation) throw new Error("Reviewer continuation missing.");
    await migration().query(
      `UPDATE bm.permission_grants SET revoked_at=transaction_timestamp(),version=version+1
        WHERE tenant_id=$1 AND membership_id=$2 AND feature='operations' AND revoked_at IS NULL`,
      [target.tenantId,reviewer.membershipId]
    );
    await expect(listReviewableUnscheduledWork(runtime(),{
      sessionId:reviewer.sessionId,limit:1,continuation:reviewFirst.continuation
    })).rejects.toMatchObject({code:"BM409",conflictKind:"STATE_CONFLICT"});
    await migration().query(
      "UPDATE bm.tenant_memberships SET status='suspended',version=version+1 WHERE tenant_id=$1 AND id=$2",
      [target.tenantId,alice.membershipId]
    );
    await expect(getOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,exceptionId:beyond.id
    })).rejects.toMatchObject({code:"FORBIDDEN"});
  });

  it("allows exact-scope read-only support detail but never a personal route", async () => {
    const target=await fixture("bridge-support");
    const alice=await employee(target,"bridge-support-alice");
    const record=await submitOwnUnscheduledWork(runtime(),{
      sessionId:alice.sessionId,employeeLocationId:requireRelationship(alice),
      startsAt:"2026-09-17T11:00:00Z",endsAt:"2026-09-17T15:00:00Z",
      breaks:[],reason:"Extra work",idempotencyKey:randomUUID()
    });
    const administratorUserId=await identity("bridge-admin");
    await runtime().query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)",[administratorUserId]);
    const adminSession=await session(administratorUserId,null,null,"email_otp");
    const startsAt=new Date(Date.now()-60_000).toISOString();
    const endsAt=new Date(Date.now()+600_000).toISOString();
    const requested=await requestSupportGrant(runtime(),{
      sessionId:adminSession,administratorId:administratorUserId,
      locationIds:[target.locationId],actions:["view"],fields:["operations.*"],
      startsAt,endsAt,mode:"READ_ONLY",recordTypes:["operations"],idempotencyKey:randomUUID()
    });
    const approved=await approveOrExtendSupportGrant(runtime(),{
      sessionId:target.owner.sessionId,grantId:requested.id,expectedVersion:requested.version,
      startsAt,endsAt,actions:["view"],fields:["operations.*"],mode:"READ_ONLY",
      recordTypes:["operations"],idempotencyKey:randomUUID()
    });
    const supportSession=await session(administratorUserId,target.tenantId,approved.id,"email_otp");
    expect((await getReviewableUnscheduledWork(runtime(),{
      sessionId:supportSession,supportGrantId:approved.id,exceptionId:record.id
    }))?.id).toBe(record.id);
    await expect(getOwnUnscheduledWork(runtime(),{
      sessionId:supportSession,exceptionId:record.id
    })).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(correctOwnUnscheduledWork(runtime(),{
      sessionId:supportSession,exceptionId:record.id,expectedVersion:1,
      startsAt:"2026-09-17T11:15:00Z",endsAt:"2026-09-17T15:15:00Z",
      breaks:[],reason:"Support impersonation",idempotencyKey:randomUUID()
    })).rejects.toMatchObject({code:"FORBIDDEN"});
  });

  it("serializes personal replay and session invalidation in both commit orders", async () => {
    const target=await fixture("bridge-replay-race");
    const alice=await employee(target,"bridge-replay-race-alice");
    await grantOperations(target,alice.membershipId);
    const shiftAssignmentId=await scheduled(target,alice);
    await clockedWhole(migration(),shiftAssignmentId);
    const log=await createOwnTimeLog(runtime(),{
      sessionId:alice.sessionId,employeeLocationId:requireRelationship(alice),shiftAssignmentId,
      startsAt:"2026-09-17T11:00:00Z",endsAt:"2026-09-17T15:00:00Z",
      breaks:[],idempotencyKey:randomUUID()
    });
    const correction={sessionId:alice.sessionId,timeLogId:log.id,expectedVersion:1,
      startsAt:"2026-09-17T11:15:00Z",endsAt:"2026-09-17T15:15:00Z",
      breaks:[],idempotencyKey:randomUUID()};
    const stored=await correctOwnTimeLog(runtime(),correction);
    const before=await migration().query<{ revisions: string; commands: string }>(
      `SELECT (SELECT count(*)::text FROM bm.time_log_revisions
               WHERE tenant_id=$1 AND time_log_id=$2) AS revisions,
              (SELECT count(*)::text FROM bm.idempotency_records
               WHERE tenant_id=$1 AND idempotency_key=$3) AS commands`,
      [target.tenantId,log.id,correction.idempotencyKey]
    );
    const invalidator=await migration().connect();
    const marker=`bm015_replay_${randomBytes(5).toString("hex")}`;
    const racerUrl=new URL(databaseUrl(testRuntimeUrl));
    racerUrl.searchParams.set("application_name",marker);
    const racer=createOwnedDatabasePool(racerUrl.toString());
    let invalidatorOpen=false;
    let replayWork: Promise<unknown> | undefined;
    await withCleanup(async () => {
      await invalidator.query("BEGIN"); invalidatorOpen=true;
      const blockerPid=Number((await invalidator.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid")).rows[0]?.pid);
      await invalidator.query(
        "UPDATE bm_auth.sessions SET expires_at=statement_timestamp()-interval '1 second' WHERE id=$1",
        [alice.sessionId]
      );
      const warmed=await racer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const replayPid=warmed.rows[0]?.pid;
      if (replayPid === undefined) throw new Error("Replay backend PID missing.");
      const outcome=correctOwnTimeLog(racer,correction).then(
        (value)=>({value,error:null as unknown}),
        (error: unknown)=>({value:null,error})
      );
      replayWork=outcome;
      await expectBlocked(replayPid,blockerPid);
      await invalidator.query("COMMIT"); invalidatorOpen=false;
      const denied=await outcome;
      expect(denied.error).toMatchObject({code:"FORBIDDEN"});
      expect(denied.value).toBeNull();
      const after=await migration().query<{ revisions: string; commands: string }>(
        `SELECT (SELECT count(*)::text FROM bm.time_log_revisions
                 WHERE tenant_id=$1 AND time_log_id=$2) AS revisions,
                (SELECT count(*)::text FROM bm.idempotency_records
                 WHERE tenant_id=$1 AND idempotency_key=$3) AS commands`,
        [target.tenantId,log.id,correction.idempotencyKey]
      );
      expect(after.rows).toEqual(before.rows);
      await migration().query(
        "UPDATE bm_auth.sessions SET expires_at=statement_timestamp()+interval '4 hours' WHERE id=$1",
        [alice.sessionId]
      );
      const replayClient=await racer.connect();
      let secondInvalidator: TenantClient | undefined;
      let invalidationWork: Promise<unknown> | undefined;
      let replayOpen=false, secondOpen=false;
      await withCleanup(async () => {
        secondInvalidator=await migration().connect();
        replayOpen=true; const replayBlockerPid=await appTransaction(replayClient);
        const raw=await replayClient.query<{ result: unknown }>(
          `SELECT bm.correct_own_time_log($1,$2,$3,$4::timestamptz,$5::timestamptz,
             $6::smallint,$7::jsonb,$8,$9) AS result`,
          [alice.sessionId,log.id,1,correction.startsAt,correction.endsAt,0,"[]","",correction.idempotencyKey]
        );
        expect(raw.rows[0]?.result).toEqual(stored);
        await secondInvalidator.query("BEGIN"); secondOpen=true;
        const invalidatorPid=Number((await secondInvalidator.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid")).rows[0]?.pid);
        const update=secondInvalidator.query(
          "UPDATE bm_auth.sessions SET expires_at=statement_timestamp()-interval '1 second' WHERE id=$1",
          [alice.sessionId]
        ).then((value)=>({value,error:null as unknown}),(error: unknown)=>({value:null,error}));
        invalidationWork=update;
        await expectBlocked(invalidatorPid,replayBlockerPid);
        await replayClient.query("COMMIT"); replayOpen=false;
        expect((await update).error).toBeNull();
        await secondInvalidator.query("COMMIT"); secondOpen=false;
        await expect(correctOwnTimeLog(runtime(),correction)).rejects.toMatchObject({code:"FORBIDDEN"});
      }, async () => { await runCleanup([
        { name: "rollback replay", run: async () => { if (replayOpen) await replayClient.query("ROLLBACK"); } },
        { name: "release replay", run: async () => { replayClient.release(replayOpen); } },
        { name: "settle invalidation", run: async () => { await invalidationWork; } },
        { name: "rollback invalidation", run: async () => { if (secondOpen) await secondInvalidator?.query("ROLLBACK"); } },
        { name: "release invalidator", run: async () => { secondInvalidator?.release(secondOpen); } }
      ]); });
    }, async () => { await runCleanup([
      { name: "rollback first invalidation", run: async () => { if (invalidatorOpen) await invalidator.query("ROLLBACK"); } },
      { name: "release first invalidator", run: async () => { invalidator.release(invalidatorOpen); } },
      { name: "settle replay", run: async () => { await replayWork; } },
      { name: "close replay pool", run: async () => { await endOwnedDatabasePool(racer); } }
    ]); });
  });

  it("linearizes a fenced page against a legacy correction and rolls back invalidation", async () => {
    const target=await fixture("bridge-fence-race");
    const alice=await employee(target,"bridge-fence-race-alice");
    const records=[];
    for (let index=0;index<2;index++) {
      records.push(await submitOwnUnscheduledWork(runtime(),{
        sessionId:alice.sessionId,employeeLocationId:requireRelationship(alice),
        startsAt:"2026-09-17T11:00:00Z",endsAt:"2026-09-17T15:00:00Z",
        breaks:[],reason:`Extra work ${index}`,idempotencyKey:randomUUID()
      }));
    }
    const first=await listOwnUnscheduledWork(runtime(),{sessionId:alice.sessionId,limit:1});
    if (!first.continuation) throw new Error("Continuation missing.");
    const firstRecord=records[0];
    if (!firstRecord) throw new Error("First exception missing.");
    const correction={sessionId:target.owner.sessionId,exceptionId:firstRecord.id,
      expectedVersion:1,startsAt:"2026-09-17T11:15:00Z",
      endsAt:"2026-09-17T15:15:00Z",breaks:[],reason:"Reviewed correction",
      idempotencyKey:randomUUID()};

    const reader=await runtime().connect();
    const writerMarker=`bm015_fence_writer_${randomBytes(4).toString("hex")}`;
    const writerUrl=new URL(databaseUrl(testRuntimeUrl));
    writerUrl.searchParams.set("application_name",writerMarker);
    const legacyWriter=createOwnedDatabasePool(writerUrl.toString());
    let readerOpen=false;
    let legacyWork: Promise<unknown> | undefined;
    await withCleanup(async () => {
      readerOpen=true; const readerPid=await appTransaction(reader);
      const heldPage=await reader.query<{ result: {items: unknown[]} }>(
        "SELECT bm.list_unscheduled_work_bridge($1,NULL,true,$2::jsonb,1) AS result",
        [alice.sessionId,JSON.stringify(first.continuation)]
      );
      expect(heldPage.rows[0]?.result.items).toHaveLength(1);
      const writerPid=(await legacyWriter.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
      if (writerPid===undefined) throw new Error("Legacy writer backend missing.");
      const write=correctUnscheduledWork(legacyWriter,correction).then(
        (value)=>({value,error:null as unknown}),
        (error: unknown)=>({value:null,error})
      );
      legacyWork=write;
      await expectBlocked(writerPid,readerPid);
      await reader.query("COMMIT"); readerOpen=false;
      const result=await write;
      expect(result.error).toBeNull();
      expect(result.value?.version).toBe(2);
      await expect(listOwnUnscheduledWork(runtime(),{
        sessionId:alice.sessionId,limit:1,continuation:first.continuation
      })).rejects.toMatchObject({code:"BM409",conflictKind:"STATE_CONFLICT"});
    }, async () => { await runCleanup([
      { name: "rollback fenced reader", run: async () => { if (readerOpen) await reader.query("ROLLBACK"); } },
      { name: "release fenced reader", run: async () => { reader.release(readerOpen); } },
      { name: "settle legacy writer", run: async () => { await legacyWork; } },
      { name: "close legacy writer", run: async () => { await endOwnedDatabasePool(legacyWriter); } }
    ]); });

    const refreshed=await listOwnUnscheduledWork(runtime(),{sessionId:alice.sessionId,limit:1});
    if (!refreshed.continuation) throw new Error("Refreshed continuation missing.");
    const writer=await runtime().connect();
    const marker=`bm015_fence_reader_${randomBytes(4).toString("hex")}`;
    const readerUrl=new URL(databaseUrl(testRuntimeUrl));
    readerUrl.searchParams.set("application_name",marker);
    const continuationReader=createOwnedDatabasePool(readerUrl.toString());
    let writerOpen=false;
    let continuationWork: Promise<unknown> | undefined;
    await withCleanup(async () => {
      writerOpen=true; const writerPid=await appTransaction(writer);
      const raw=await writer.query<{result: unknown}>(
        `SELECT bm.correct_unscheduled_work($1,NULL,$2,$3,$4::timestamptz,
           $5::timestamptz,$6::smallint,$7::jsonb,$8,$9) AS result`,
        [target.owner.sessionId,firstRecord.id,2,"2026-09-17T11:30:00Z",
          "2026-09-17T15:30:00Z",0,"[]","Rollback candidate",randomUUID()]
      );
      expect(raw.rows[0]?.result).toBeDefined();
      const readerPid=(await continuationReader.query<{pid:number}>(
        "SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
      if (readerPid===undefined) throw new Error("Continuation reader backend missing.");
      const pending=listOwnUnscheduledWork(continuationReader,{
        sessionId:alice.sessionId,limit:1,continuation:refreshed.continuation
      }).then((value)=>({value,error:null as unknown}),(error:unknown)=>({value:null,error}));
      continuationWork=pending;
      await expectBlocked(readerPid,writerPid);
      await writer.query("ROLLBACK"); writerOpen=false;
      const resumed=await pending;
      expect(resumed.error).toBeNull();
      expect(resumed.value?.items).toHaveLength(1);
      expect((await migration().query<{version:number}>(
        "SELECT current_version AS version FROM bm.unscheduled_work WHERE tenant_id=$1 AND id=$2",
        [target.tenantId,firstRecord.id]
      )).rows[0]?.version).toBe(2);
    }, async () => { await runCleanup([
      { name: "rollback fence writer", run: async () => { if (writerOpen) await writer.query("ROLLBACK"); } },
      { name: "release fence writer", run: async () => { writer.release(writerOpen); } },
      { name: "settle continuation", run: async () => { await continuationWork; } },
      { name: "close continuation reader", run: async () => { await endOwnedDatabasePool(continuationReader); } }
    ]); });
  });
});
