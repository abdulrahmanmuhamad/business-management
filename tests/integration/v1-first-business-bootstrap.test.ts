import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, describe, expect, it } from "vitest";
import {
  bootstrapFirstBusiness,
  createDatabasePool,
  provisionIdentity,
  type DatabasePool,
  type FirstBusinessBootstrapInput
} from "@bm/database";

if (existsSync(".env")) process.loadEnvFile(".env");
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
if (migrationUrl === undefined || runtimeUrl === undefined) {
  throw new Error("TEST_MIGRATION_DATABASE_URL and TEST_DATABASE_URL are required.");
}
const migrationBase = new URL(migrationUrl);
const runtimeBase = new URL(runtimeUrl);
const adminPool = createDatabasePool(migrationUrl);

afterAll(async () => {
  await adminPool.end();
});

const approvedInput: FirstBusinessBootstrapInput = {
  ownerEmail: "elghanaminc@gmail.com",
  legalName: "Elghanam INC.",
  displayName: "Elghanam INC.",
  locationName: "Crown Belair",
  addressText: "5901 Belair Rd, Baltimore, MD 21206",
  timezone: "America/New_York",
  currency: "USD",
  locationType: "gas_station",
  businessDayCutoff: "00:00",
  pncWindowCutoff: "22:00"
};

function databaseUrlFor(base: URL, name: string): string {
  const url = new URL(base.toString());
  url.pathname = `/${name}`;
  return url.toString();
}

async function disposableDatabase<T>(runTest: (pools: {
  readonly runtime: DatabasePool;
  readonly inspector: DatabasePool;
}) => Promise<T>): Promise<T> {
  const name = `bm051_${randomUUID().replaceAll("-", "")}_test`;
  if (!/^bm051_[a-f0-9]{32}_test$/u.test(name)) throw new Error("Unsafe disposable database name.");
  const disposableMigrationUrl = databaseUrlFor(migrationBase, name);
  const disposableRuntimeUrl = databaseUrlFor(runtimeBase, name);
  await adminPool.query(`CREATE DATABASE "${name}"`);
  const migrated = spawnSync(process.execPath, [resolve("packages/database/scripts/migrate.mjs")], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, MIGRATION_DATABASE_URL: disposableMigrationUrl }
  });
  expect(migrated.status, `${migrated.stdout}\n${migrated.stderr}`).toBe(0);
  const runtime = createDatabasePool(disposableRuntimeUrl);
  const inspector = createDatabasePool(disposableMigrationUrl);
  try {
    return await runTest({ runtime, inspector });
  } finally {
    await Promise.all([runtime.end(), inspector.end()]);
    let activeConnections = 0;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      activeConnections = Number((await adminPool.query<{ count: string }>(
        "SELECT count(*) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
        [name]
      )).rows[0]?.count ?? "0");
      if (activeConnections === 0) break;
      await delay(50);
    }
    if (activeConnections !== 0) {
      throw new Error(`Disposable bootstrap database retained ${activeConnections} connection(s).`);
    }
    await adminPool.query(`DROP DATABASE "${name}"`);
  }
}

async function counts(pool: DatabasePool): Promise<Record<string, number>> {
  const result = await pool.query<Record<string, number>>(
    `SELECT
      (SELECT count(*)::int FROM bm.tenants) AS tenants,
      (SELECT count(*)::int FROM bm.legal_entities) AS legal_entities,
      (SELECT count(*)::int FROM bm.locations) AS locations,
      (SELECT count(*)::int FROM bm.tenant_memberships) AS memberships,
      (SELECT count(*)::int FROM bm.audit_events) AS audit_events,
      (SELECT count(*)::int FROM bm.outbox_events) AS outbox_events,
      (SELECT count(*)::int FROM bm.permission_grants) AS permission_grants,
      (SELECT count(*)::int FROM bm.first_business_bootstrap_records) AS bootstrap_records`
  );
  return result.rows[0] ?? {};
}

describe("V1 first-business bootstrap", () => {
  it("keeps the bootstrap storage behind forced RLS and command-only runtime access", () =>
    disposableDatabase(async ({ runtime, inspector }) => {
      const acl = await inspector.query<{
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        app_select: boolean;
        app_insert: boolean;
        worker_select: boolean;
        executor_select: boolean;
        executor_insert: boolean;
        app_execute: boolean;
        worker_execute: boolean;
        app_bypassrls: boolean;
        worker_bypassrls: boolean;
      }>(
        `SELECT
          cls.relrowsecurity,
          cls.relforcerowsecurity,
          has_table_privilege('bm_app','bm.first_business_bootstrap_records','SELECT') AS app_select,
          has_table_privilege('bm_app','bm.first_business_bootstrap_records','INSERT') AS app_insert,
          has_table_privilege('bm_worker','bm.first_business_bootstrap_records','SELECT') AS worker_select,
          has_table_privilege('bm_queue_executor','bm.first_business_bootstrap_records','SELECT') AS executor_select,
          has_table_privilege('bm_queue_executor','bm.first_business_bootstrap_records','INSERT') AS executor_insert,
          has_function_privilege('bm_app','bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)','EXECUTE') AS app_execute,
          has_function_privilege('bm_worker','bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)','EXECUTE') AS worker_execute,
          app.rolbypassrls AS app_bypassrls,
          worker.rolbypassrls AS worker_bypassrls
         FROM pg_class AS cls
         JOIN pg_namespace AS ns ON ns.oid = cls.relnamespace
         JOIN pg_roles AS app ON app.rolname = 'bm_app'
         JOIN pg_roles AS worker ON worker.rolname = 'bm_worker'
         WHERE ns.nspname = 'bm' AND cls.relname = 'first_business_bootstrap_records'`
      );
      expect(acl.rows).toEqual([{
        relrowsecurity: true,
        relforcerowsecurity: true,
        app_select: false,
        app_insert: false,
        worker_select: false,
        executor_select: true,
        executor_insert: true,
        app_execute: true,
        worker_execute: false,
        app_bypassrls: false,
        worker_bypassrls: false
      }]);
      await expect(runtime.query("SELECT count(*) FROM bm.first_business_bootstrap_records"))
        .rejects.toThrow(/permission denied/u);
    }));

  it("creates the approved first business once and returns the existing result for identical reruns", () =>
    disposableDatabase(async ({ runtime, inspector }) => {
      await provisionIdentity(runtime, {
        email: "unverified-owner@example.invalid",
        name: "Unverified Owner",
        emailVerified: false
      });
      await expect(bootstrapFirstBusiness(runtime, {
        ...approvedInput,
        ownerEmail: "unverified-owner@example.invalid"
      })).rejects.toMatchObject({ code: "BM403" });
      expect(await counts(inspector)).toMatchObject({ tenants: 0, bootstrap_records: 0 });

      const ownerId = await provisionIdentity(runtime, {
        email: approvedInput.ownerEmail.toUpperCase(),
        name: "Elghanam Owner",
        emailVerified: true
      });
      const created = await bootstrapFirstBusiness(runtime, approvedInput);
      expect(created).toMatchObject({
        owner_user_id: ownerId,
        display_name: "Elghanam INC.",
        legal_name: "Elghanam INC.",
        location_name: "Crown Belair",
        location_type: "gas_station",
        timezone: "America/New_York",
        currency: "USD",
        address_recorded_as_bootstrap_metadata: "5901 Belair Rd, Baltimore, MD 21206"
      });
      const afterCreate = await counts(inspector);
      expect(afterCreate).toMatchObject({
        tenants: 1,
        legal_entities: 1,
        locations: 1,
        memberships: 1,
        audit_events: 1,
        outbox_events: 1,
        bootstrap_records: 1
      });
      const outboxEvent = await inspector.query<{
        event_type: string;
        schema_version: number;
        payload: Record<string, unknown>;
      }>(
        "SELECT event_type, schema_version, payload FROM bm.outbox_events WHERE aggregate_id = $1",
        [created.tenant_id]
      );
      expect(outboxEvent.rows).toHaveLength(1);
      expect(outboxEvent.rows[0]).toMatchObject({
        event_type: "business.bootstrap.completed.v1",
        schema_version: 1
      });
      expect(Object.keys(outboxEvent.rows[0]?.payload ?? {}).sort()).toEqual([
        "legal_entity_id",
        "location_id",
        "owner_membership_id",
        "owner_user_id",
        "tenant_id"
      ]);
      expect(outboxEvent.rows[0]?.payload).toMatchObject({
        tenant_id: created.tenant_id,
        legal_entity_id: created.legal_entity_id,
        location_id: created.location_id,
        owner_user_id: created.owner_user_id,
        owner_membership_id: created.owner_membership_id
      });
      expect(JSON.stringify(outboxEvent.rows[0]?.payload)).not.toMatch(/email|address|Elghanam|Belair/u);

      const replayed = await bootstrapFirstBusiness(runtime, approvedInput);
      expect(replayed).toEqual(created);
      expect(await counts(inspector)).toEqual(afterCreate);

      const ownerMembership = await inspector.query<{ role: string; protected_primary: boolean }>(
        "SELECT role, protected_primary FROM bm.tenant_memberships WHERE user_id = $1",
        [ownerId]
      );
      expect(ownerMembership.rows).toEqual([{ role: "primary_owner", protected_primary: true }]);
    }));

  it("rejects changed input and nonmatching verified users after completion without duplicating effects", () =>
    disposableDatabase(async ({ runtime, inspector }) => {
      await provisionIdentity(runtime, {
        email: approvedInput.ownerEmail,
        name: "Elghanam Owner",
        emailVerified: true
      });
      const created = await bootstrapFirstBusiness(runtime, approvedInput);
      const afterCreate = await counts(inspector);
      await expect(bootstrapFirstBusiness(runtime, {
        ...approvedInput,
        locationName: "Changed Crown Belair"
      })).rejects.toMatchObject({ code: "BM409" });

      await provisionIdentity(runtime, {
        email: "other-owner@example.invalid",
        name: "Other Owner",
        emailVerified: true
      });
      await expect(bootstrapFirstBusiness(runtime, {
        ...approvedInput,
        ownerEmail: "other-owner@example.invalid"
      })).rejects.toMatchObject({ code: "BM403" });

      expect(await bootstrapFirstBusiness(runtime, approvedInput)).toEqual(created);
      expect(await counts(inspector)).toEqual(afterCreate);
    }));

  it("serializes concurrent identical bootstrap attempts into one business", () =>
    disposableDatabase(async ({ runtime, inspector }) => {
      await provisionIdentity(runtime, {
        email: approvedInput.ownerEmail,
        name: "Elghanam Owner",
        emailVerified: true
      });
      const results = await Promise.all(Array.from({ length: 6 }, () => bootstrapFirstBusiness(runtime, approvedInput)));
      expect(new Set(results.map((result) => result.tenant_id)).size).toBe(1);
      expect(new Set(results.map((result) => result.location_id)).size).toBe(1);
      expect(await counts(inspector)).toMatchObject({
        tenants: 1,
        legal_entities: 1,
        locations: 1,
        memberships: 1,
        audit_events: 1,
        outbox_events: 1,
        bootstrap_records: 1
      });
    }));
});
