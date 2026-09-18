import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createDatabasePool,
  createTenantFoundation,
  executeFoundationCounterCommand,
  processOneFoundationDelivery,
  provisionTenantPrimaryOwner,
  withWorkerTransaction,
  type TenantClient
} from "@bm/database";
import {
  withPolicyTransaction,
  type PolicyTransactionContext
} from "../../packages/database/src/pool.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required.");
const workerDatabaseUrl = process.env.TEST_WORKER_DATABASE_URL;
if (!workerDatabaseUrl) throw new Error("TEST_WORKER_DATABASE_URL is required.");
const migrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (!migrationDatabaseUrl) throw new Error("TEST_MIGRATION_DATABASE_URL is required.");

const pool = createDatabasePool(databaseUrl);
const workerPool = createDatabasePool(workerDatabaseUrl);
const inspectorPool = createDatabasePool(migrationDatabaseUrl);

interface Fixture {
  readonly tenantId: string;
  readonly actorId: string;
  readonly membershipId: string;
  readonly legalEntityId: string;
  readonly locationId: string;
}

interface FoundationClaim {
  readonly tenant_id: string;
  readonly event_id: string;
  readonly lease_token: string;
  readonly worker_principal: string;
}

async function createFixture(label: string): Promise<Fixture> {
  const fixture = {
    tenantId: randomUUID(), actorId: randomUUID(), legalEntityId: randomUUID(), locationId: randomUUID()
  };
  await createTenantFoundation(pool, {
    ...fixture,
    tenantName: `Synthetic R4 capability ${label} tenant`,
    legalEntityName: `Synthetic capability ${label} entity`,
    locationName: `Synthetic capability ${label} location`,
    locationType: "gas_station",
    timezone: "America/New_York",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  await pool.query(
    `INSERT INTO bm_auth.users (id, name, email, email_verified, status)
     VALUES ($1, $2, $3, true, 'active')`,
    [fixture.actorId, `Synthetic capability ${label} owner`,
      `mg02-r4-${label.toLowerCase()}-${fixture.actorId}@example.invalid`]
  );
  const membershipId = await provisionTenantPrimaryOwner(pool, fixture.tenantId, fixture.actorId);
  return { ...fixture, membershipId };
}

function command(fixture: Fixture) {
  return {
    tenantId: fixture.tenantId,
    actorId: fixture.actorId,
    locationId: fixture.locationId,
    counterId: randomUUID(),
    name: "Synthetic capability-confidentiality counter",
    delta: "1",
    expectedVersion: 0,
    idempotencyKey: randomUUID()
  };
}

async function claimDelivery(fixture: Fixture): Promise<FoundationClaim> {
  const event = await executeFoundationCounterCommand(pool, command(fixture));
  const result = await withWorkerTransaction(workerPool, (client) => client.query<{ result: {
    status: "claimed" | "idle" | "quarantined";
    tenant_id?: string;
    event_id?: string;
    lease_token?: string;
    worker_principal?: string;
  } }>("SELECT bm.queue_claim_next_foundation_delivery() AS result"));
  const claim = result.rows[0]?.result;
  if (claim?.status !== "claimed" || claim.event_id !== event.outboxEventId ||
      claim.tenant_id === undefined || claim.lease_token === undefined || claim.worker_principal === undefined) {
    throw new Error("Expected the synthetic foundation delivery to be claimed.");
  }
  return {
    tenant_id: claim.tenant_id,
    event_id: claim.event_id,
    lease_token: claim.lease_token,
    worker_principal: claim.worker_principal
  };
}

async function settleDelivery(claim: FoundationClaim): Promise<boolean> {
  const settled = await withWorkerTransaction(workerPool, (client) => client.query<{ settled: boolean }>(
    "SELECT bm.queue_settle_foundation_delivery_success($1, $2) AS settled",
    [claim.event_id, claim.lease_token]
  ));
  return settled.rows[0]?.settled === true;
}

async function withClaim<T>(fixture: Fixture, callback: (claim: FoundationClaim) => Promise<T>): Promise<T> {
  const claim = await claimDelivery(fixture);
  try {
    return await callback(claim);
  } finally {
    await settleDelivery(claim).catch(() => false);
  }
}

async function expectAppDenied(
  context: PolicyTransactionContext,
  sql: string,
  values: readonly unknown[] = []
): Promise<void> {
  await expect(withPolicyTransaction(pool, context, (client: TenantClient) => client.query(sql, values)))
    .rejects.toThrow(/permission denied for table outbox_deliveries/u);
}

let tenantA: Fixture;
let tenantB: Fixture;
let administratorId: string;
let readOnlyGrantId: string;
let fullGrantId: string;

beforeAll(async () => {
  tenantA = await createFixture("A");
  tenantB = await createFixture("B");
  administratorId = randomUUID();
  readOnlyGrantId = randomUUID();
  fullGrantId = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.users (id, name, email, email_verified, status)
     VALUES ($1, 'Synthetic R4 platform administrator', $2, true, 'active')`,
    [administratorId, `mg02-r4-admin-${administratorId}@example.invalid`]
  );
  await pool.query(
    "INSERT INTO bm_auth.platform_administrators (user_id, status) VALUES ($1, 'active')",
    [administratorId]
  );
  await inspectorPool.query(
        `INSERT INTO bm.support_grants
         (tenant_id, id, administrator_user_id, mode, locations, features, actions, fields,
          starts_at, ends_at, status, requested_by_user_id, approved_by_membership_id, approved_at,
          record_types,public_actions,public_fields,scope_contract_version)
        VALUES
         ($1, $2, $4, 'READ_ONLY', ARRAY[$5]::uuid[], ARRAY['evidence'], ARRAY['view'], ARRAY['evidence'],
          statement_timestamp() - interval '1 minute', statement_timestamp() + interval '1 hour',
          'approved', $4, $6, statement_timestamp(),ARRAY['evidence'],ARRAY['view'],ARRAY['evidence'],1),
         ($1, $3, $4, 'FULL', ARRAY[$5]::uuid[], ARRAY['evidence'], ARRAY['view'], ARRAY['evidence'],
          statement_timestamp() - interval '1 minute', statement_timestamp() + interval '1 hour',
          'approved', $4, $6, statement_timestamp(),ARRAY['evidence'],ARRAY['view'],ARRAY['evidence'],1)`,
    [tenantA.tenantId, readOnlyGrantId, fullGrantId, administratorId,
      tenantA.locationId, tenantA.membershipId]
  );
});

beforeEach(async () => {
  for (let index = 0; index < 500; index += 1) {
    if ((await processOneFoundationDelivery(workerPool)).status === "idle") break;
  }
});

afterAll(() => Promise.all([pool.end(), workerPool.end(), inspectorPool.end()]));

describe("MG-02 R4 application delivery capability confidentiality", () => {
  it("records the exact least-privilege delivery ACL in PostgreSQL catalogs", async () => {
    const privileges = (await inspectorPool.query(
      `SELECT
         has_table_privilege('bm_app', 'bm.outbox_deliveries', 'SELECT') AS app_select,
         has_table_privilege('bm_app', 'bm.outbox_deliveries', 'INSERT') AS app_insert,
         has_table_privilege('bm_app', 'bm.outbox_deliveries', 'UPDATE') AS app_update,
         has_table_privilege('bm_app', 'bm.outbox_deliveries', 'DELETE') AS app_delete,
         has_table_privilege('bm_worker', 'bm.outbox_deliveries', 'SELECT') AS worker_select,
         has_table_privilege('bm_worker', 'bm.outbox_deliveries', 'INSERT') AS worker_insert,
         has_table_privilege('bm_worker', 'bm.outbox_deliveries', 'UPDATE') AS worker_update,
         has_table_privilege('bm_queue_executor', 'bm.outbox_deliveries', 'SELECT') AS executor_select,
         has_table_privilege('bm_queue_executor', 'bm.outbox_deliveries', 'UPDATE') AS executor_update,
         has_table_privilege('public', 'bm.outbox_deliveries', 'SELECT') AS public_select`
    )).rows[0];
    expect(privileges).toEqual({
      app_select: false, app_insert: true, app_update: false, app_delete: false,
      worker_select: false, worker_insert: false, worker_update: false,
      executor_select: true, executor_update: true, public_select: false
    });

    const columns = await inspectorPool.query<{ column_name: string; app_select: boolean; public_select: boolean }>(
      `SELECT column_name,
              has_column_privilege('bm_app', 'bm.outbox_deliveries', column_name, 'SELECT') AS app_select,
              has_column_privilege('public', 'bm.outbox_deliveries', column_name, 'SELECT') AS public_select
         FROM information_schema.columns
        WHERE table_schema = 'bm' AND table_name = 'outbox_deliveries'
        ORDER BY ordinal_position`
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      "tenant_id", "event_id", "consumer", "status", "attempt_count", "available_at",
      "locked_at", "processed_at", "last_error", "max_attempts", "failed_at",
      "quarantined_at", "lease_token", "lease_expires_at", "claimed_by_service"
    ]);
    expect(columns.rows.every((row) => !row.app_select && !row.public_select)).toBe(true);
  });

  it("denies every direct claim-internal column to a normal owner", () => withClaim(tenantA, async (claim) => {
    const context = { actorId: tenantA.actorId, tenantId: tenantA.tenantId };
    for (const column of ["lease_token", "claimed_by_service", "lease_expires_at"]) {
      await expectAppDenied(
        context,
        `SELECT ${column} FROM bm.outbox_deliveries WHERE event_id = $1`,
        [claim.event_id]
      );
    }
  }));

  it("denies SELECT star instead of silently returning capability fields", () => withClaim(tenantA, (claim) =>
    expectAppDenied(
      { actorId: tenantA.actorId, tenantId: tenantA.tenantId },
      "SELECT * FROM bm.outbox_deliveries WHERE event_id = $1",
      [claim.event_id]
    )
  ));

  it("denies row_to_json and whole-row capability extraction", () => withClaim(tenantA, async (claim) => {
    const context = { actorId: tenantA.actorId, tenantId: tenantA.tenantId };
    await expectAppDenied(
      context,
      "SELECT row_to_json(delivery) FROM bm.outbox_deliveries AS delivery WHERE event_id = $1",
      [claim.event_id]
    );
    await expectAppDenied(
      context,
      "SELECT delivery FROM bm.outbox_deliveries AS delivery WHERE event_id = $1",
      [claim.event_id]
    );
  }));

  it("denies JSON construction from the capability", () => withClaim(tenantA, (claim) =>
    expectAppDenied(
      { actorId: tenantA.actorId, tenantId: tenantA.tenantId },
      "SELECT jsonb_build_object('lease_token', lease_token) FROM bm.outbox_deliveries WHERE event_id = $1",
      [claim.event_id]
    )
  ));

  it("denies casts, concatenation, CASE, subqueries, and CTE extraction", () => withClaim(tenantA, async (claim) => {
    const context = { actorId: tenantA.actorId, tenantId: tenantA.tenantId };
    for (const sql of [
      "SELECT CAST(lease_token AS text) FROM bm.outbox_deliveries WHERE event_id = $1",
      "SELECT lease_token::text || '' FROM bm.outbox_deliveries WHERE event_id = $1",
      "SELECT CASE WHEN lease_token IS NULL THEN 'missing' ELSE lease_token::text END FROM bm.outbox_deliveries WHERE event_id = $1",
      "SELECT (SELECT lease_token FROM bm.outbox_deliveries WHERE event_id = $1)",
      "WITH claimed AS (SELECT lease_token FROM bm.outbox_deliveries WHERE event_id = $1) SELECT lease_token FROM claimed"
    ]) {
      await expectAppDenied(context, sql, [claim.event_id]);
    }
  }));

  it("denies Tenant A discovery of both Tenant A and Tenant B active tokens", async () => {
    const claimA = await claimDelivery(tenantA);
    const claimB = await claimDelivery(tenantB);
    try {
      const context = { actorId: tenantA.actorId, tenantId: tenantA.tenantId };
      for (const claim of [claimA, claimB]) {
        await expectAppDenied(
          context,
          "SELECT lease_token FROM bm.outbox_deliveries WHERE event_id = $1",
          [claim.event_id]
        );
      }
    } finally {
      await Promise.all([settleDelivery(claimA), settleDelivery(claimB)]);
    }
  });

  it("denies a platform-administrator application context without support", () => withClaim(tenantA, (claim) =>
    expectAppDenied(
      { actorId: administratorId, tenantId: tenantA.tenantId },
      "SELECT lease_token FROM bm.outbox_deliveries WHERE event_id = $1",
      [claim.event_id]
    )
  ));

  it("denies an active READ_ONLY support context", () => withClaim(tenantA, (claim) =>
    expectAppDenied(
      { actorId: administratorId, tenantId: tenantA.tenantId, supportGrantId: readOnlyGrantId },
      "SELECT lease_token FROM bm.outbox_deliveries WHERE event_id = $1",
      [claim.event_id]
    )
  ));

  it("denies an active FULL support context", () => withClaim(tenantA, (claim) =>
    expectAppDenied(
      { actorId: administratorId, tenantId: tenantA.tenantId, supportGrantId: fullGrantId },
      "SELECT lease_token FROM bm.outbox_deliveries WHERE event_id = $1",
      [claim.event_id]
    )
  ));

  it("keeps legitimate application enqueue while delivery status remains worker-internal", async () => {
    const event = await executeFoundationCounterCommand(pool, command(tenantA));
    expect((await inspectorPool.query<{ status: string }>(
      "SELECT status FROM bm.outbox_deliveries WHERE tenant_id = $1 AND event_id = $2",
      [tenantA.tenantId, event.outboxEventId]
    )).rows[0]).toEqual({ status: "pending" });
    await expectAppDenied(
      { actorId: tenantA.actorId, tenantId: tenantA.tenantId },
      "SELECT status FROM bm.outbox_deliveries WHERE event_id = $1",
      [event.outboxEventId]
    );
    expect(await processOneFoundationDelivery(workerPool)).toEqual({
      status: "processed", eventId: event.outboxEventId
    });
  });

  it("returns the fresh capability only from the mediated worker claim", () => withClaim(tenantA, async (claim) => {
    expect(claim).toMatchObject({
      tenant_id: tenantA.tenantId,
      worker_principal: "bm_test_worker_runtime"
    });
    expect(claim.lease_token).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
    );
  }));

  it("settles through the worker capability and invalidates the stored token", async () => {
    const claim = await claimDelivery(tenantA);
    expect(await settleDelivery(claim)).toBe(true);
    expect((await inspectorPool.query(
      `SELECT status, lease_token, claimed_by_service, lease_expires_at
         FROM bm.outbox_deliveries WHERE tenant_id = $1 AND event_id = $2`,
      [tenantA.tenantId, claim.event_id]
    )).rows[0]).toEqual({
      status: "processed", lease_token: null, claimed_by_service: null, lease_expires_at: null
    });
  });

  it("keeps an inspector-confirmed active capability hidden from bm_app after claim", () =>
    withClaim(tenantA, async (claim) => {
      expect((await inspectorPool.query<{ lease_token: string }>(
        `SELECT lease_token FROM bm.outbox_deliveries
          WHERE tenant_id = $1 AND event_id = $2 AND status = 'processing'`,
        [tenantA.tenantId, claim.event_id]
      )).rows[0]?.lease_token).toBe(claim.lease_token);
      await expectAppDenied(
        { actorId: tenantA.actorId, tenantId: tenantA.tenantId },
        "SELECT lease_token FROM bm.outbox_deliveries WHERE event_id = $1",
        [claim.event_id]
      );
    })
  );
});
