import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  addTenantMembership, assignLocation, createTenantFoundation,
  createScheduleVersion, publishScheduleVersion, delegatePermission, provisionIdentity,
  provisionTenantPrimaryOwner, createTimeLog, createOwnTimeLog, correctOwnTimeLog, correctTimeLog,
  setEffectiveRate, getOwnPay,
  createTemporaryCoverageGrantForSubject, revokeTemporaryCoverageGrantForSubject,
  listLocationTimeLogsBridge, classifyTimekeepingError, evaluateWorkCoverage,
  type DatabasePool, type PublishedAssignmentInput, type TenantClient,
  type TimeLogCreateInput, type TimeLogProjection
} from "@bm/database";

import { createOwnedDatabasePool as createDatabasePool, endOwnedDatabasePool, awaitOwnedPoolDisconnects } from "../support/owned-database-pool";
import { createManagerDisposableDatabase, dropManagerDisposableDatabase } from "../support/manager-create-drop";

const managerTeardowns: { name: string; run: () => Promise<void> }[] = [];
// 30s deletion + existing bounded inspection/disconnect work; bodies stay 20s.
afterEach(async () => { await runCleanup(managerTeardowns.splice(0)); }, 60_000);

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testRuntimeUrl = process.env.TEST_DATABASE_URL;
const testMigrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (testRuntimeUrl === undefined || testMigrationUrl === undefined) {
  throw new Error("BM-015 bridge tests require configured disposable test URLs.");
}

const databaseName = `bm015_create_${randomBytes(8).toString("hex")}`;
function databaseUrl(base: string): string {
  const url = new URL(base);
  url.pathname = `/${databaseName}`;
  return url.toString();
}
const sourceInspector = createDatabasePool(testMigrationUrl);
let inspector: DatabasePool | undefined;
let pool: DatabasePool | undefined;
let created = false;
const proofEvidence:unknown[]=[];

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
  if (failures.length > 1) throw new AggregateError(failures, "Manager time-log operation and cleanup failed.");
}

interface ManagerCreateBackend {
  pid: number;
  role: string | null;
  backend_type: string | null;
  state: string | null;
  application_name: string | null;
}
async function waitForManagerCreateDisconnect(
  name: string, timeoutMs = 3_000,
  onPending: (backends: ManagerCreateBackend[]) => void | Promise<void> = (backends) => {
    console.info("BM-015 manager-create disconnect pending", { database: name, backends });
  }
): Promise<void> {
  if (!/^bm015_create_[0-9a-f]{16}$/u.test(name)) {
    throw new Error("Not an exact disposable manager-create database.");
  }
  const deadline = performance.now() + timeoutMs;
  let reported = false;
  for (;;) {
    const result = await sourceInspector.query<ManagerCreateBackend>(
      `SELECT pid,usename AS role,backend_type,state,left(application_name,80) AS application_name
         FROM pg_stat_activity WHERE datname=$1 ORDER BY pid LIMIT 20`, [name]
    );
    if (result.rows.length === 0) return;
    if (!reported) { reported = true; await onPending(result.rows); }
    if (performance.now() >= deadline) {
      throw new Error(`Exact manager-create database still has backends: ${JSON.stringify(result.rows)}`);
    }
    await delay(Math.min(25, Math.max(1, deadline - performance.now())));
  }
}

async function dropManagerCreateDatabase(
  name: string, onPending?: (backends: ManagerCreateBackend[]) => void | Promise<void>
): Promise<void> {
  // pg-pool end() can resolve before PostgreSQL completes backend disconnection.
  await waitForManagerCreateDisconnect(name, 3_000, onPending);
  await dropManagerDisposableDatabase(sourceInspector, name);
}

async function assertManagerCreateAbsent(name: string): Promise<void> {
  const remaining = await sourceInspector.query("SELECT 1 FROM pg_database WHERE datname=$1", [name]);
  if (remaining.rowCount !== 0) throw new Error("Exact test database remains.");
}

beforeAll(async () => {
  const source = await sourceInspector.query<{ database: string }>("SELECT current_database() AS database");
  if (source.rows[0]?.database !== "bm_test") throw new Error("Bridge test source is not bm_test.");
  await createManagerDisposableDatabase(sourceInspector, databaseName);
  created = true;
  const migrationUrl = databaseUrl(testMigrationUrl);
  inspector = createDatabasePool(migrationUrl);
  for (const name of readdirSync("packages/database/migrations").filter(name=>/^0[0-3][0-9]_.*\.sql$/u.test(name)).sort()) {
    await inspector.query(readFileSync(resolve("packages/database/migrations",name),"utf8"));
  }
  pool = createDatabasePool(databaseUrl(testRuntimeUrl));
});

afterAll(async () => {
  await runCleanup([
    { name: "save blocking and lookup evidence", run:async()=>{
      mkdirSync(".local/bm015-manager-create",{recursive:true});
      writeFileSync(`.local/bm015-manager-create/proofs-${databaseName}.json`,JSON.stringify(proofEvidence,null,2));
    } },
    { name: "close runtime pool", run: async () => { if (pool) await endOwnedDatabasePool(pool); } },
    { name: "close inspector pool", run: async () => { if (inspector) await endOwnedDatabasePool(inspector); } },
    { name: "drop exact bridge test database", run: async () => {
      if (!created) return;
      await dropManagerCreateDatabase(databaseName);
    } },
    { name: "verify exact bridge test database absent", run: async () => {
      if (created) await assertManagerCreateAbsent(databaseName);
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
  for (let attempt=0;attempt<500;attempt++) {
    const result=await migration().query<{ blockers: number[] }>(
      "SELECT pg_blocking_pids($1) AS blockers",[waitingPid]
    );
    if (result.rows[0]?.blockers.includes(blockerPid)) {
      proofEvidence.push({waitingPid,blockerPid,blockers:result.rows[0].blockers});
      return;
    }
    await new Promise<void>(resolveImmediate=>setImmediate(resolveImmediate));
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


function request(target: Fixture, subject: Actor, actor: Actor, shiftAssignmentId: string): TimeLogCreateInput {
  return {sessionId:actor.sessionId,locationId:target.locationId,
    employeeLocationId:requireRelationship(subject),shiftAssignmentId,
    startsAt:"2026-09-17T11:00:00Z",endsAt:"2026-09-17T15:00:00Z",
    breaks:[{startsAt:"2026-09-17T12:00:00Z",endsAt:"2026-09-17T12:15:00Z"}],
    notes:"Synthetic delegated work",idempotencyKey:randomUUID()};
}
async function snapshot(target: Fixture) {
  const tables=["time_logs","time_log_revisions","time_log_breaks","unscheduled_work",
    "unscheduled_work_revisions","idempotency_records","audit_events","outbox_events","timekeeping_list_fences"];
  const result: Record<string,unknown>={};
  for (const table of tables) result[table]=(await migration().query(
    "SELECT to_jsonb(t) AS row FROM bm."+table+" AS t WHERE tenant_id=$1 ORDER BY to_jsonb(t)::text",[target.tenantId]
  )).rows;
  return result;
}
let reproduction: {target:Fixture; subject:Actor; manager:Actor; inputs:TimeLogCreateInput[]} | undefined;
describe("BM-015 selected employee creation",()=>{
  it("waits for its restricted-role backend after pool end without forcing or targeting another database", async () => {
    const privileges = await sourceInspector.query<{ rolsuper: boolean; signal: boolean; runtime_member: boolean }>(
      `SELECT rolsuper,pg_has_role(current_user,'pg_signal_backend','MEMBER') AS signal,
              pg_has_role(current_user,$1,'MEMBER') AS runtime_member
         FROM pg_roles WHERE rolname=current_user`, [new URL(testRuntimeUrl).username]
    );
    expect(privileges.rows[0]).toEqual({ rolsuper: false, signal: false, runtime_member: false });
    await expect(waitForManagerCreateDisconnect("bm_test", 1)).rejects.toThrow(
      "Not an exact disposable manager-create database."
    );
    const name = `bm015_create_${randomBytes(8).toString("hex")}`;
    const url = new URL(testRuntimeUrl);
    url.pathname = `/${name}`;
    url.searchParams.set("application_name", "bm015_manager_disconnect_regression");
    const closing = createDatabasePool(url.toString());
    let stream: Socket | undefined;
    let client: TenantClient | undefined;
    let ended = false, databaseCreated = false;
    await withCleanup(async () => {
      await createManagerDisposableDatabase(sourceInspector, name); databaseCreated = true;
      client = await closing.connect();
      const diagnostic = await client.query<ManagerCreateBackend>(
        `SELECT pid,usename AS role,backend_type,state,application_name
           FROM pg_stat_activity WHERE datname=$1 AND pid=pg_backend_pid()`, [name]
      );
      expect(diagnostic.rows[0]).toMatchObject({ role: new URL(testRuntimeUrl).username,
        backend_type: "client backend", application_name: "bm015_manager_disconnect_regression" });
      stream = (client as TenantClient & { connection: { stream: Socket } }).connection.stream;
      stream.cork(); client.release(); client = undefined;
      await closing.end(); ended = true;
      expect(closing.totalCount).toBe(0);
      await expect(sourceInspector.query(`DROP DATABASE ${name} WITH (FORCE)`))
        .rejects.toMatchObject({ code: "42501", message: "permission denied to terminate process" });
      let observed = false;
      await waitForManagerCreateDisconnect(name, 3_000, async (backends) => {
        expect(backends).toHaveLength(1);
        expect(backends[0]?.pid).toBe(diagnostic.rows[0]?.pid);
        observed = true;
        stream?.uncork();
        await awaitOwnedPoolDisconnects(closing);
      });
      expect(observed).toBe(true);
      // Successful deletion and absence assertions run in the teardown hook.
      expect((await sourceInspector.query<{ database: string }>("SELECT current_database() AS database")).rows)
        .toEqual([{ database: "bm_test" }]);
    }, async () => {
      managerTeardowns.push({ name: "restricted-role regression disposal", run: async () => {
        stream?.uncork(); client?.release();
        await runCleanup([
          { name: "close regression runtime", run: async () => { if (!ended) await endOwnedDatabasePool(closing); } },
          { name: "await regression physical disconnect", run: async () => { await awaitOwnedPoolDisconnects(closing); } },
          { name: "drop regression database", run: async () => {
            if (databaseCreated) await dropManagerCreateDatabase(name);
          } },
          { name: "verify regression database absent", run: async () => { await assertManagerCreateAbsent(name); } }
        ]);
      } });
    });
  });

  it("bounds persistent-backend cleanup and retains original and independent cleanup failures", async () => {
    const name = `bm015_create_${randomBytes(8).toString("hex")}`;
    const url = new URL(testRuntimeUrl); url.pathname = `/${name}`;
    const held = createDatabasePool(url.toString());
    const original = new Error("original manager-create test failure");
    let databaseCreated = false, attempted = false;
    await withCleanup(async () => {
      await createManagerDisposableDatabase(sourceInspector, name); databaseCreated = true;
      await held.query("SELECT 1");
      const failure = await withCleanup(async () => { throw original; }, async () => { await runCleanup([
        { name: "disconnect wait", run: async () => { await dropManagerCreateDatabase(name); } },
        { name: "verify absence", run: async () => { attempted = true; await assertManagerCreateAbsent(name); } }
      ]); }).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      const combined = (failure as AggregateError).errors as Error[];
      expect(combined).toHaveLength(2);
      expect(combined[0]).toBe(original);
      const errors = (combined[1] as AggregateError).errors as Error[];
      expect(errors).toHaveLength(2);
      expect(errors[0]?.message).toContain("Exact manager-create database still has backends");
      expect(errors[0]?.cause).toBeInstanceOf(Error);
      expect(errors[1]?.message).toContain("Exact test database remains");
      expect(attempted).toBe(true);
      expect((await held.query("SELECT 1 AS alive")).rows).toEqual([{ alive: 1 }]);
      expect((await sourceInspector.query<{ database: string }>("SELECT current_database() AS database")).rows)
        .toEqual([{ database: "bm_test" }]);
    }, async () => {
      managerTeardowns.push({ name: "retained-client regression disposal", run: async () => {
        await runCleanup([
          { name: "release held backend", run: async () => { await endOwnedDatabasePool(held); } },
          { name: "drop regression database", run: async () => {
            if (databaseCreated) await dropManagerCreateDatabase(name);
          } },
          { name: "verify regression database absent", run: async () => { await assertManagerCreateAbsent(name); } }
        ]);
      } });
    });
  });

  it("isolates the 30-second deletion budget from ordinary pool and server queries", async () => {
    const name = `bm015_create_${randomBytes(8).toString("hex")}`;
    const baseline = (await sourceInspector.query("SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock")).rows[0];
    const calls: { text: string; timeout: unknown; scheduled: unknown[] }[] = [];
    let effective: { statement: string; lock: string } | undefined;
    let driverDefault: number | undefined;
    const recording = new Proxy(sourceInspector, {
      get(target, property, receiver) {
        if (property !== "connect") {
          const value: unknown = Reflect.get(target, property, receiver);
          return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, target, args) as unknown : value;
        }
        return async () => {
          const client = await target.connect();
          // A deliberately shorter inherited session budget must not defeat DROP.
          try { await client.query("SET statement_timeout='1s'; SET lock_timeout='2s'"); }
          catch (error) { client.release(true); throw error; }
          return new Proxy(client, {
            get(connection, key, connectionReceiver) {
              if (key !== "query") return Reflect.get(connection, key, connectionReceiver) as unknown;
              return async (...args: unknown[]) => {
                const input = args[0] as string | { text: string; query_timeout?: number };
                const text = typeof input === "string" ? input : input.text;
                if (text.startsWith("DROP DATABASE")) {
                  driverDefault = (connection as unknown as { connectionParameters: { query_timeout: number } }).connectionParameters.query_timeout;
                  effective = (await connection.query<{ statement: string; lock: string }>(
                    "SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock")).rows[0];
                }
                // Observe the real driver's timer selection without changing time.
                const timer = vi.spyOn(globalThis, "setTimeout");
                try {
                  const result = Reflect.apply(connection.query, connection, args) as Promise<unknown>;
                  calls.push({ text, timeout: typeof input === "string" ? undefined : input.query_timeout,
                    scheduled: timer.mock.calls.map(call => call[1]) });
                  return result;
                } finally { timer.mockRestore(); }
              };
            }
          });
        };
      }
    });
    await createManagerDisposableDatabase(recording, name);
    managerTeardowns.push({ name: "administrative budget regression", run: async () => {
      await dropManagerDisposableDatabase(recording, name);
      expect(calls.filter(call => call.text.startsWith("DROP DATABASE"))).toEqual([{ text: `DROP DATABASE "${name}"`, timeout: 30_000, scheduled: [30_000] }]);
      expect(calls.filter(call => !call.text.startsWith("DROP DATABASE")).every(call => call.timeout === undefined && call.scheduled.length === 1 && call.scheduled[0] === 5_000)).toBe(true);
      expect(driverDefault).toBe(5_000);
      expect(sourceInspector.options.query_timeout).toBe(5_000);
      expect(runtime().options.query_timeout).toBe(5_000);
      expect(effective).toEqual({ statement: "30s", lock: "30s" });
      expect((await sourceInspector.query("SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock")).rows[0]).toEqual(baseline);
      await assertManagerCreateAbsent(name);
    } });
  });

  it("preserves genuine deletion errors, original errors and independent absence checks", async () => {
    const name = `bm015_create_${randomBytes(8).toString("hex")}`;
    const original = new Error("Original assertion before administrative deletion");
    let readOnly = true;
    const faulted = new Proxy(sourceInspector, {
      get(target, property, receiver) {
        if (property !== "connect") {
          const value: unknown = Reflect.get(target, property, receiver);
          return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, target, args) as unknown : value;
        }
        return async () => {
          const client = await target.connect();
          try {
            if (readOnly) await client.query("SET default_transaction_read_only=on");
            return client;
          } catch (error) { client.release(true); throw error; }
        };
      }
    });
    await createManagerDisposableDatabase(faulted, name);
    managerTeardowns.push({ name: "genuine deletion error regression", run: async () => {
      await withCleanup(async () => {
        const failure = await withCleanup(async () => { throw original; },
          () => dropManagerDisposableDatabase(faulted, name)).then(() => null, (error: unknown) => error);
        expect(failure).toBeInstanceOf(AggregateError);
        const combined = (failure as AggregateError).errors as unknown[];
        expect(combined[0]).toBe(original);
        expect(combined[1]).toBeInstanceOf(AggregateError);
        const errors = (combined[1] as AggregateError).errors as unknown[];
        expect(errors).toHaveLength(2);
        expect(errors[0]).toMatchObject({ code: "25006" });
        expect(errors[1]).toMatchObject({ message: "Exact test database remains after manager-create cleanup." });
        expect((await sourceInspector.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount).toBe(1);
        expect((await sourceInspector.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=$1", [name])).rows[0]).toEqual({ count: 0 });
      }, async () => {
        readOnly = false;
        await dropManagerDisposableDatabase(faulted, name);
        await assertManagerCreateAbsent(name);
      });
    } });
  });

  it("detects a retained owned client without deleting its database or disconnecting it", async () => {
    const name = `bm015_create_${randomBytes(8).toString("hex")}`;
    await createManagerDisposableDatabase(sourceInspector, name);
    const url = new URL(testRuntimeUrl); url.pathname = `/${name}`;
    const held = createDatabasePool(url.toString());
    managerTeardowns.push({ name: "administrative retained-client regression", run: async () => {
      await runCleanup([
        { name: "close held client physically", run: () => endOwnedDatabasePool(held) },
        { name: "delete exact owned database", run: () => dropManagerDisposableDatabase(sourceInspector, name) },
        { name: "verify absence", run: () => assertManagerCreateAbsent(name) }
      ]);
    } });
    const pid = (await held.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
    const failure = await dropManagerDisposableDatabase(sourceInspector, name).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    const errors = (failure as AggregateError).errors as Error[];
    expect(errors.map(error => error.message)).toEqual([
      "Exact manager-create database still has backends.", "Exact test database remains after manager-create cleanup."
    ]);
    expect((await held.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid).toBe(pid);
    expect((await sourceInspector.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount).toBe(1);
  });

  it("rejects protected, pre-existing and unowned database identities", async () => {
    await expect(dropManagerDisposableDatabase(sourceInspector, "bm_test")).rejects.toThrow("Not an exact disposable manager-create database.");
    await expect(createManagerDisposableDatabase(sourceInspector, databaseName)).rejects.toThrow("already exists; refusing ownership");
    await expect(dropManagerDisposableDatabase(sourceInspector, `bm015_create_${randomBytes(8).toString("hex")}`)).rejects.toThrow("not created by this fixture");
    expect((await sourceInspector.query("SELECT 1 FROM pg_database WHERE datname=current_database()")).rowCount).toBe(1);
    expect((await sourceInspector.query("SELECT 1 FROM pg_database WHERE datname=$1", [databaseName])).rowCount).toBe(1);
  });

  it("reproduces owner AND manager denial on unchanged 039 with real subject coverage",async()=>{
    const target=await fixture("general-before"), subject=await employee(target,"covered-subject");
    const delegated=await manager(target,"delegated-actor");
    await grantOperations(target,delegated.membershipId);
    await grantOperations(target,subject.membershipId);
    const shift=await scheduled(target,subject);
    const coverage=await evaluateWorkCoverage(runtime(),{sessionId:subject.sessionId,
      locationId:target.locationId,workStartAt:"2026-09-17T11:00:00Z",
      workEndAt:"2026-09-17T15:00:00Z",action:"create",fields:["operations.*"]});
    expect(coverage.covered).toBe(true);
    const inputs=[request(target,subject,target.owner,shift),request(target,subject,delegated,shift)];
    const before=await snapshot(target);
    for (const input of inputs) await expect(createTimeLog(runtime(),input)).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await snapshot(target)).toEqual(before);
    reproduction={target,subject,manager:delegated,inputs};
  });
  it("applies 040 and closes the exact owner AND manager requests without changing actor or subject",async()=>{
    if (!reproduction) throw new Error("Reproduction fixture missing.");
    await migration().query(readFileSync("packages/database/migrations/040_bm015_manager_time_log_creation.sql","utf8"));
    const {target,subject,inputs}=reproduction;
    for (const [index,input] of inputs.entries()) {
      const actor=index===0 ? target.owner : reproduction.manager;
      const log=await createTimeLog(runtime(),input);
      expect(log).toMatchObject({subject_membership_id:subject.membershipId,
        original_author_id:actor.membershipId,employee_location_id:requireRelationship(subject),
        worked_seconds:"13500.000000",authorization_basis:"published_assignment",
        shift_assignment_id:input.shiftAssignmentId,worked_minutes_exact:{whole_minutes:225,remaining_seconds:"0.000000"}});
      expect(new Date(log.editable_until).getTime()-new Date(log.created_at).getTime()).toBe(36*3600000);
      expect(log.breaks).toEqual([{starts_at:"2026-09-17T12:00:00+00:00",ends_at:"2026-09-17T12:15:00+00:00"}]);
      await assertEffects(target,actor,input,log,input.shiftAssignmentId);
      const before=await snapshot(target);
      expect(await createTimeLog(runtime(),input)).toEqual(log);
      expect(await snapshot(target)).toEqual(before);
      await expect(createTimeLog(runtime(),{...input,notes:"changed"})).rejects.toMatchObject({code:"BM409",conflictKind:"IDEMPOTENCY_CONFLICT"});
      expect(await snapshot(target)).toEqual(before);
    }
  });
  it("creates temporary-basis logs for both actors and binds replay and correction to grant A",async()=>{
    const {target,subject,actor,grant,input}=await covered("temporary");
    for (const acting of [target.owner,actor]) {
      const ownInput={...input,sessionId:acting.sessionId,idempotencyKey:randomUUID()};
      const log=await createTimeLog(runtime(),ownInput);
      expect(log).toMatchObject({authorization_basis:"temporary_assignment",shift_assignment_id:null,
        subject_membership_id:subject.membershipId,original_author_id:acting.membershipId,worked_seconds:"13500.000000"});
      await assertEffects(target,acting,ownInput,log,grant);
      const before=await snapshot(target);
      expect(await createTimeLog(runtime(),ownInput)).toEqual(log);
      expect(await createTimeLog(runtime(),{...ownInput,shiftAssignmentId:randomUUID()})).toEqual(log);
      expect(await snapshot(target)).toEqual(before);
    }
    const log=await createTimeLog(runtime(),input);
    const replacement=await temporary(target,subject);
    expect(replacement).not.toBe(grant);
    await revokeTemporaryCoverageGrantForSubject(runtime(),{sessionId:target.owner.sessionId,
      locationId:target.locationId,temporaryCoverageGrantId:grant,expectedVersion:1,
      reason:"Synthetic revoke original coverage",idempotencyKey:randomUUID()});
    const before=await snapshot(target);
    await expect(createTimeLog(runtime(),input)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(correctTimeLog(runtime(),{sessionId:actor.sessionId,locationId:target.locationId,
      timeLogId:log.id,expectedVersion:1,startsAt:input.startsAt,endsAt:input.endsAt,breaks:input.breaks,
      idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(correctOwnTimeLog(runtime(),{sessionId:subject.sessionId,timeLogId:log.id,
      expectedVersion:1,startsAt:input.startsAt,endsAt:input.endsAt,breaks:input.breaks,
      idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await snapshot(target)).toEqual(before);
  });

  it("rejects wrong scope, subject, assignment, missing and revoked authority without effects",async()=>{
    const {target,subject,actor,input}=await covered("published");
    const other=await employee(target,"uncovered");
    const foreign=await fixture("foreign"), foreignSubject=await employee(foreign,"foreign-subject");
    const unprivileged=await manager(target,"view-only");
    const cases=[
      {...input,sessionId:unprivileged.sessionId},
      {...input,locationId:target.otherLocationId},
      {...input,employeeLocationId:requireRelationship(other)},
      {...input,employeeLocationId:requireRelationship(foreignSubject)},
      {...input,sessionId:foreign.owner.sessionId},
      {...input,sessionId:subject.sessionId,employeeLocationId:requireRelationship(actor)}
    ];
    const before=await snapshot(target);
    for (const item of cases) await expect(createTimeLog(runtime(),item)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(createTimeLog(runtime(),{...input,shiftAssignmentId:randomUUID()})).rejects.toMatchObject({code:"BM422"});
    expect(await snapshot(target)).toEqual(before);
    await createTimeLog(runtime(),input);
    await migration().query("UPDATE bm.permission_grants SET revoked_at=statement_timestamp(),version=version+1 WHERE tenant_id=$1 AND membership_id=$2 AND feature='operations'",
      [target.tenantId,actor.membershipId]);
    const revoked=await snapshot(target);
    for (const key of [input.idempotencyKey,randomUUID()]) {
      await expect(createTimeLog(runtime(),{...input,idempotencyKey:key})).rejects.toMatchObject({code:"FORBIDDEN"});
    }
    expect(await snapshot(target)).toEqual(revoked);
  });

  it("rejects partial, outside and grace-only work and inactive subject or revoked assignment",async()=>{
    const {target,subject,input}=await covered("published");
    const before=await snapshot(target);
    for (const [startsAt,endsAt] of [
      ["2026-09-17T09:59:00Z","2026-09-17T11:00:00Z"],
      ["2026-09-17T09:31:00Z","2026-09-17T09:59:00Z"],
      ["2026-09-17T21:00:00Z","2026-09-17T22:01:00Z"],
      ["2026-09-18T11:00:00Z","2026-09-18T15:00:00Z"]
    ] as const) await expect(createTimeLog(runtime(),{...input,startsAt,endsAt,breaks:[]}))
      .rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await snapshot(target)).toEqual(before);
    await migration().query("UPDATE bm.employee_location_assignments SET status='inactive' WHERE tenant_id=$1 AND id=$2",[target.tenantId,requireRelationship(subject)]);
    const inactive=await snapshot(target);
    await expect(createTimeLog(runtime(),input)).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await snapshot(target)).toEqual(inactive);
    await migration().query("UPDATE bm.employee_location_assignments SET status='active' WHERE tenant_id=$1 AND id=$2",[target.tenantId,requireRelationship(subject)]);
    const log=await createTimeLog(runtime(),input);
    await migration().query("UPDATE bm.shift_assignments SET state='revoked',version=version+1,revoked_at=statement_timestamp(),revoked_by_actor_id=$3 WHERE tenant_id=$1 AND id=$2",[target.tenantId,input.shiftAssignmentId,target.owner.userId]);
    const invalid=await snapshot(target);
    await expect(createTimeLog(runtime(),input)).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await snapshot(target)).toEqual(invalid);
    expect(log.subject_membership_id).toBe(subject.membershipId);
  });

  it("rejects inactive membership, incomplete grants and invalid temporary work bases",async()=>{
    const {target,subject,input}=await covered("published");
    const partial=await manager(target,"partial-permissions");
    await delegatePermission(runtime(),{tenantId:target.tenantId,actorUserId:target.owner.userId,
      subjectMembershipId:partial.membershipId,grant:{locationId:target.locationId,feature:"operations",
        actions:["create"],fields:["payroll"],canDelegate:false},idempotencyKey:randomUUID()});
    const before=await snapshot(target);
    await expect(createTimeLog(runtime(),{...input,sessionId:partial.sessionId})).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await snapshot(target)).toEqual(before);
    await migration().query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=statement_timestamp(),version=version+1 WHERE tenant_id=$1 AND id=$2",[target.tenantId,subject.membershipId]);
    const inactive=await snapshot(target);
    await expect(createTimeLog(runtime(),input)).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await snapshot(target)).toEqual(inactive);
    const tempSubject=await employee(target,"invalid-temp-basis");
    for (const [actions,fields,startsAt,endsAt] of [
      [["view"],["operations.*"],"2026-09-17T10:00:00Z","2026-09-17T22:00:00Z"],
      [["create"],["payroll"],"2026-09-17T10:00:00Z","2026-09-17T22:00:00Z"],
      [["create"],["operations.*"],"2026-09-17T10:00:00Z","2026-09-17T13:00:00Z"],
      [["create"],["operations.*"],"2026-09-17T13:00:00Z","2026-09-17T22:00:00Z"]
    ] as const) await createTemporaryCoverageGrantForSubject(runtime(),{sessionId:target.owner.sessionId,
      locationId:target.locationId,subjectMembershipId:tempSubject.membershipId,actions,fields,startsAt,endsAt,
      overlapApproved:true,reason:"Synthetic incomplete coverage",idempotencyKey:randomUUID()});
    const noCombined=await snapshot(target);
    await expect(createTimeLog(runtime(),{...input,employeeLocationId:requireRelationship(tempSubject)}))
      .rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await snapshot(target)).toEqual(noCombined);
  });

  it("preserves exact fractional-second earnings operands for the selected employee",async()=>{
    const {target,subject,actor}=await covered("temporary");
    // The pay week is the LOCATION's local week (a UTC week put the hour in the previous local week between Monday 00:00
    // and ~06:00 UTC: hosted run 47755407110). The hour must already be over or it earns nothing yet: 10:00 local on
    // Monday of this week, or an hour that ended just now when the test runs earlier on Monday.
    const times=(await migration().query<{starts:string;ends:string;rate_start:string;into_week:string}>(`SELECT
      bm.operations_utc_text(w.start) AS starts,
      bm.operations_utc_text(w.start+interval '1 hour 1.125 seconds') AS ends,
      bm.operations_utc_text(w.week_start) AS rate_start,
      extract(epoch FROM statement_timestamp()-w.week_start)::text AS into_week
      FROM (SELECT k.week_start, k.week_start+LEAST(interval '10 hours',statement_timestamp()-k.week_start-interval '1 hour 2 seconds') AS start
              FROM (SELECT (date_trunc('week',statement_timestamp() AT TIME ZONE l.timezone) AT TIME ZONE l.timezone) AS week_start
                      FROM bm.locations l WHERE l.tenant_id=$1 AND l.id=$2) k) w`,[target.tenantId,target.locationId])).rows[0];
    if (times && Number(times.into_week) < 3_700) return; // The first hour of the local week: no completed hour exists in it yet.
    if (!times) throw new Error("Current pay week missing.");
    const grant=await temporary(target,subject,times.starts,times.ends);
    await setEffectiveRate(runtime(),{sessionId:target.owner.sessionId,locationId:target.locationId,
      employeeLocationId:requireRelationship(subject),hourlyRate:"17.125000",currency:"USD",
      effectiveFrom:times.rate_start,effectiveUntil:null,calculationPolicyId:randomUUID(),idempotencyKey:randomUUID()});
    const input={...request(target,subject,actor,randomUUID()),startsAt:times.starts,endsAt:times.ends,breaks:[]};
    const log=await createTimeLog(runtime(),input);
    expect(log.worked_seconds).toBe("3601.125000");
    expect(log.worked_minutes_exact).toEqual({whole_minutes:60,remaining_seconds:"1.125000"});
    await assertEffects(target,actor,input,log,grant);
    const pay=await getOwnPay(runtime(),{sessionId:subject.sessionId});
    expect(pay.items).toHaveLength(1);
    expect(pay.items[0]).toMatchObject({subject_membership_id:subject.membershipId,
      employee_location_id:requireRelationship(subject),worked_seconds:"3601.125000",
      earning_segments:[{hourly_rate:"17.125000",worked_seconds:"3601.125000",divisor_seconds_per_hour:"3600"}]});
    expect((await getOwnPay(runtime(),{sessionId:actor.sessionId})).items)
      .not.toEqual(pay.items);
  });

  it("uses actual overnight containment and existing effective-date semantics",async()=>{
    const {target,subject,actor}=await covered("temporary");
    const grant=await temporary(target,subject,"2026-09-18T02:00:00Z","2026-09-18T10:00:00Z");
    const input={...request(target,subject,actor,randomUUID()),startsAt:"2026-09-18T03:00:00Z",
      endsAt:"2026-09-18T09:00:00Z",breaks:[]};
    const log=await createTimeLog(runtime(),input);
    expect(log.worked_seconds).toBe("21600.000000");
    await assertEffects(target,actor,input,log,grant);
    await migration().query("UPDATE bm.employee_location_assignments SET active_until='2026-09-17' WHERE tenant_id=$1 AND id=$2",[target.tenantId,requireRelationship(subject)]);
    const before=await snapshot(target);
    await expect(createTimeLog(runtime(),input)).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await snapshot(target)).toEqual(before);
  });

  it("keeps personal routes own-only and shares one general/personal operation namespace",async()=>{
    const {target,subject,actor,input}=await covered("published");
    await grantOperations(target,subject.membershipId);
    const managerLog=await createTimeLog(runtime(),input);
    const before=await snapshot(target);
    await expect(createOwnTimeLog(runtime(),input)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(correctOwnTimeLog(runtime(),{sessionId:subject.sessionId,timeLogId:managerLog.id,
      expectedVersion:1,startsAt:input.startsAt,endsAt:input.endsAt,breaks:input.breaks,
      idempotencyKey:randomUUID()})).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await snapshot(target)).toEqual(before);
    for (const personalFirst of [true,false]) {
      const ownInput={...input,sessionId:subject.sessionId,idempotencyKey:randomUUID()};
      const first=personalFirst ? createOwnTimeLog : createTimeLog;
      const second=personalFirst ? createTimeLog : createOwnTimeLog;
      const ownLog=await first(runtime(),ownInput);
      const ownBefore=await snapshot(target);
      expect(await second(runtime(),ownInput)).toEqual(ownLog);
      expect(await snapshot(target)).toEqual(ownBefore);
      await assertEffects(target,subject,ownInput,ownLog,input.shiftAssignmentId);
    }
    expect(actor.membershipId).not.toBe(subject.membershipId);
  });

  it("rotates bridge traversal fences only on committed general creation",async()=>{
    const {target,input}=await covered("published");
    for (let n=0;n<2;n++) await createTimeLog(runtime(),{...input,idempotencyKey:randomUUID()});
    const listInput={sessionId:target.owner.sessionId,locationId:target.locationId,limit:1};
    const page=await listLocationTimeLogsBridge(runtime(),listInput);
    expect(page.continuation).not.toBeNull();
    if (!page.continuation) throw new Error("Missing bridge continuation.");
    const before=await snapshot(target);
    const client=await runtime().connect();
    try { await appTransaction(client); await createInside(client,input); }
    finally { try {await client.query("ROLLBACK");} finally {client.release();} }
    expect(await snapshot(target)).toEqual(before);
    await listLocationTimeLogsBridge(runtime(),{...listInput,continuation:page.continuation});
    await createTimeLog(runtime(),input);
    await expect(listLocationTimeLogsBridge(runtime(),{...listInput,continuation:page.continuation}))
      .rejects.toMatchObject({code:"BM409",conflictKind:"STATE_CONFLICT"});
  });

  it.each([
    ["permission",false],["permission",true],["published",false],
    ["published",true],["temporary",false],["temporary",true]
  ] as const)("serializes %s invalidation against creation/replay=%s in both orders",async(kind,replay)=>{
    for (const invalidationFirst of [true,false]) {
      const data=await covered(kind==="temporary" ? "temporary" : "published");
      const {target,actor,input,grant}=data;
      const stored=replay ? await createTimeLog(runtime(),input) : undefined;
      const sql=kind==="permission"
        ? "UPDATE bm.permission_grants SET revoked_at=statement_timestamp(),version=version+1 WHERE tenant_id=$1 AND membership_id=$2 AND feature='operations'"
        : kind==="published"
          ? "UPDATE bm.shift_assignments SET state='revoked',version=version+1,revoked_at=statement_timestamp(),revoked_by_actor_id=$3 WHERE tenant_id=$1 AND id=$2"
          : "UPDATE bm.temporary_coverage_grants SET status='revoked',version=version+1,revoked_at=statement_timestamp(),revoked_by_actor_id=$3 WHERE tenant_id=$1 AND id=$2";
      const params=kind==="permission" ? [target.tenantId,actor.membershipId] : [target.tenantId,grant,target.owner.userId];
      const command=await runtime().connect(),invalidator=await migration().connect();
      let pending:Promise<unknown>|undefined; let bodyError:unknown;
      const before=await snapshot(target);
      try {
        const commandPid=await appTransaction(command);
        await invalidator.query("BEGIN");
        const invalidatorRow=(await invalidator.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0];
        if (!invalidatorRow) throw new Error("Missing invalidator backend.");
        const invalidatorPid=invalidatorRow.pid;
        proofEvidence.push({kind,replay,invalidationFirst,commandPid,invalidatorPid});
        if (invalidationFirst) {
          await invalidator.query(sql,params);
          const outcome=createInside(command,input).then(value=>({value,error:undefined}),error=>({value:undefined,error}));
          pending=outcome;
          await expectBlocked(commandPid,invalidatorPid);
          await invalidator.query("COMMIT");
          expect((await outcome).error).toMatchObject({code:"FORBIDDEN"});
          await command.query("ROLLBACK");
        } else {
          const result=await createInside(command,input);
          if (stored) expect(result).toEqual(stored);
          const outcome=invalidator.query(sql,params).then(()=>({error:undefined}),error=>({error}));
          pending=outcome;
          await expectBlocked(invalidatorPid,commandPid);
          await command.query("COMMIT");
          expect((await outcome).error).toBeUndefined();
          await invalidator.query("COMMIT");
        }
      } catch(error) {bodyError=error;}
      const cleanupErrors:unknown[]=[];
      // Release both possible blockers before awaiting any outstanding query.
      const rollbacks=await Promise.allSettled([command.query("ROLLBACK"),invalidator.query("ROLLBACK")]);
      for (const result of rollbacks) if (result.status==="rejected") cleanupErrors.push(result.reason);
      if (pending) await pending;
      for (const client of [command,invalidator]) {
        try {client.release();} catch(error) {cleanupErrors.push(error);}
      }
      if (bodyError || cleanupErrors.length) throw new AggregateError([...(bodyError ? [bodyError] : []),...cleanupErrors],"Creation barrier proof failed.");
      const after=await snapshot(target);
      if (invalidationFirst || replay) expect(after).toEqual(before);
      else {
        const count=await migration().query("SELECT count(*)::int AS count FROM bm.time_logs WHERE tenant_id=$1",[target.tenantId]);
        expect(count.rows[0]?.count).toBe(1);
      }
      await expect(createTimeLog(runtime(),input)).rejects.toMatchObject({code:"FORBIDDEN"});
      expect(await snapshot(target)).toEqual(after);
    }
  });

  it("keeps helper private, capability owners/search paths intact, and infrastructure errors internal",async()=>{
    const catalog=await migration().query(`SELECT p.proname,pg_get_userbyid(p.proowner) AS owner,
      p.prosecdef,p.provolatile,p.proconfig,
      has_function_privilege('bm_app',p.oid,'EXECUTE') AS app,
      has_function_privilege('bm_worker',p.oid,'EXECUTE') AS worker,
      EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='bm'
      AND p.proname IN ('lock_time_log_subject_coverage','create_time_log_common','create_time_log','create_own_time_log')`);
    expect(catalog.rows).toHaveLength(4);
    for (const row of catalog.rows) expect(row).toMatchObject({owner:"bm_queue_executor",prosecdef:true,
      provolatile:"v",proconfig:["search_path=pg_catalog"],worker:false,public:false,
      app:["create_time_log","create_own_time_log"].includes(row.proname)});
    const workerUrl=process.env.TEST_WORKER_DATABASE_URL;
    if (!workerUrl) throw new Error("Worker test connection required.");
    const workerPool=createDatabasePool(databaseUrl(workerUrl));
    try { for (const role of ["bm_app","bm_worker"]) {
      const client=await (role==="bm_app" ? runtime() : workerPool).connect();
      try {
        await client.query("BEGIN"); await client.query(`SET LOCAL ROLE ${role}`);
        const error=await client.query("SELECT bm.lock_time_log_subject_coverage(NULL,NULL,NULL,NULL,NULL,NULL,NULL)")
          .then(()=>undefined,(reason:unknown)=>reason);
        expect(error).toMatchObject({code:"42501"}); expect(classifyTimekeepingError(error)).toBeUndefined();
      } finally {try {await client.query("ROLLBACK");} finally {client.release();}}
    } } finally {await endOwnedDatabasePool(workerPool);}
    const {target,subject,grant}=await covered("published");
    for (const [sql,params] of [
      ["SELECT id FROM bm.employee_location_assignments WHERE tenant_id=$1 AND id=$2",[target.tenantId,requireRelationship(subject)]],
      ["SELECT id FROM bm.shift_assignments WHERE tenant_id=$1 AND employee_location_assignment_id=$2 AND state='published' AND resolved_start_at<=$3 AND resolved_end_at>=$4",[target.tenantId,requireRelationship(subject),"2026-09-17T11:00:00Z","2026-09-17T15:00:00Z"]],
      ["SELECT id FROM bm.shift_assignments WHERE tenant_id=$1 AND id=$2",[target.tenantId,grant]]
    ] as const) {
      const plan=await migration().query("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) "+sql,[...params]);
      proofEvidence.push({lookup:sql,plan:plan.rows});
      expect(plan.rows[0]?.["QUERY PLAN"][0].Plan["Actual Rows"]).toBe(1);
    }
  });
});

async function temporary(target:Fixture,subject:Actor,startsAt="2026-09-17T10:00:00Z",endsAt="2026-09-17T22:00:00Z") {
  const result=await createTemporaryCoverageGrantForSubject(runtime(),{sessionId:target.owner.sessionId,
    locationId:target.locationId,subjectMembershipId:subject.membershipId,startsAt,endsAt,
    actions:["create"],fields:["operations.*"],overlapApproved:true,reason:"Synthetic work coverage",idempotencyKey:randomUUID()});
  return result.temporaryCoverageGrantId;
}
async function covered(basis:"published"|"temporary") {
  const target=await fixture(`general-${basis}`),subject=await employee(target,`subject-${basis}`);
  const actor=await manager(target,`manager-${basis}`);
  await grantOperations(target,actor.membershipId);
  const grant=basis==="published" ? await scheduled(target,subject) : await temporary(target,subject);
  return {target,subject,actor,grant,input:request(target,subject,actor,basis==="published" ? grant : randomUUID())};
}
async function createInside(client:TenantClient,input:TimeLogCreateInput):Promise<TimeLogProjection> {
  try {
    const result=await client.query<{result:TimeLogProjection}>(
      "SELECT bm.create_time_log($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,0::smallint,$8::jsonb,$9,$10) AS result",
      [input.sessionId,input.supportGrantId??null,input.locationId??null,input.employeeLocationId,
        input.shiftAssignmentId,input.startsAt,input.endsAt,JSON.stringify(input.breaks.map(item=>({starts_at:item.startsAt,ends_at:item.endsAt}))),
        input.notes??"",input.idempotencyKey]);
    if (!result.rows[0]) throw new Error("Missing create result.");
    return result.rows[0].result;
  } catch(error) {throw classifyTimekeepingError(error)??error;}
}

async function assertEffects(target:Fixture,actor:Actor,input:TimeLogCreateInput,log:TimeLogProjection,basisId:string) {
  const result=await migration().query(`SELECT
    (SELECT schedule_authority_id FROM bm.time_logs WHERE tenant_id=$1 AND id=$2) AS basis,
    (SELECT count(*)::int FROM bm.time_log_revisions WHERE tenant_id=$1 AND time_log_id=$2) AS revisions,
    (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1 AND record_id=$2 AND actor_id=$3) AS audit,
    (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2 AND actor->>'id'=$3::text) AS outbox,
    (SELECT response FROM bm.idempotency_records WHERE tenant_id=$1 AND actor_id=$3
      AND operation='timekeeping.time_log.create' AND idempotency_key=$4) AS response`,
    [target.tenantId,log.id,actor.userId,input.idempotencyKey]);
  expect(result.rows[0]).toEqual({basis:basisId,revisions:1,audit:1,outbox:1,response:log});
}
