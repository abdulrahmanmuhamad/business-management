import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  allocateRecordedPayment,
  assignLocation,
  createDatabasePool,
  createPayout,
  createTenantFoundation,
  decideEmployeeAdvance,
  delegatePermission,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  recordAdvanceRepayment,
  requestOwnAdvance,
  type TenantClient
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) {
  throw new Error("BM-016 concurrency tests require isolated test database URLs.");
}

const pool = createDatabasePool(runtimeUrl);
const inspector = createDatabasePool(migrationUrl);

interface Actor { userId: string; membershipId: string; sessionId: string; employeeLocationId?: string }
interface Fixture { tenantId: string; locationId: string; owner: Actor; employee: Actor }
interface Payout { id: string; version: number; revisionId?: string; economicEventId: string | null; occurredAt: string }
type Outcome<T> = { status: "fulfilled"; value: T } | { status: "rejected"; reason: unknown };

function observed<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value) => ({ status: "fulfilled" as const, value }),
    (reason: unknown) => ({ status: "rejected" as const, reason })
  );
}

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true
  });
}

async function session(userId: string, tenantId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenantId]
  );
  return id;
}

async function fixture(label: string): Promise<Fixture> {
  const tenantId = randomUUID();
  const locationId = randomUUID();
  await createTenantFoundation(pool, {
    tenantId, legalEntityId: randomUUID(), locationId,
    tenantName: `Synthetic ${label} tenant`, legalEntityName: `Synthetic ${label} entity`,
    locationName: `Synthetic ${label} location`, locationType: "gas_station",
    timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
    pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
  });
  const ownerUserId = await identity(`${label}-owner`);
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
  const employeeUserId = await identity(`${label}-employee`);
  const employeeMembershipId = await addTenantMembership(pool, {
    tenantId, actorUserId: ownerUserId, subjectUserId: employeeUserId,
    role: "employee", idempotencyKey: randomUUID()
  });
  const employeeLocationId = await assignLocation(pool, {
    tenantId, actorUserId: ownerUserId, membershipId: employeeMembershipId, locationId,
    role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
  });
  return {
    tenantId, locationId,
    owner: { userId: ownerUserId, membershipId: ownerMembershipId, sessionId: await session(ownerUserId, tenantId) },
    employee: {
      userId: employeeUserId, membershipId: employeeMembershipId,
      employeeLocationId, sessionId: await session(employeeUserId, tenantId)
    }
  };
}

function employeeLocation(target: Fixture): string {
  if (target.employee.employeeLocationId === undefined) throw new Error("Missing employee location.");
  return target.employee.employeeLocationId;
}

async function manager(target: Fixture, label: string): Promise<Actor & { permissionId: string }> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId, actorUserId: target.owner.userId, subjectUserId: userId,
    role: "manager", idempotencyKey: randomUUID()
  });
  const employeeLocationId = await assignLocation(pool, {
    tenantId: target.tenantId, actorUserId: target.owner.userId, membershipId,
    locationId: target.locationId, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
  });
  const permissionId = await delegatePermission(pool, {
    tenantId: target.tenantId, actorUserId: target.owner.userId, subjectMembershipId: membershipId,
    grant: {
      locationId: target.locationId, feature: "operations", actions: ["view", "create", "approve"],
      fields: ["operations.*", "payroll"], canDelegate: false
    },
    idempotencyKey: randomUUID()
  });
  return { userId, membershipId, employeeLocationId, permissionId, sessionId: await session(userId, target.tenantId) };
}

async function payout(target: Fixture, amount: string): Promise<Payout> {
  const occurredAt = (await inspector.query<{ value: string }>(
    "SELECT bm.operations_utc_text(statement_timestamp()) AS value"
  )).rows[0]?.value;
  if (occurredAt === undefined) throw new Error("Could not resolve payout occurrence time.");
  return createPayout(pool, {
    sessionId: target.owner.sessionId, locationId: target.locationId,
    occurredAt, method: "Cash", purpose: "Payroll",
    amount: { currency: "USD", minorUnits: amount }, paySubjectId: employeeLocation(target),
    idempotencyKey: randomUUID()
  }) as Promise<Payout>;
}

async function approvedAdvance(target: Fixture, amount = "100"): Promise<{ id: string; version: number }> {
  const requested = await requestOwnAdvance(pool, {
    sessionId: target.employee.sessionId, employeeLocationId: employeeLocation(target),
    amount: { currency: "USD", minorUnits: amount }, requestedDate: "2026-09-24",
    idempotencyKey: randomUUID()
  });
  return decideEmployeeAdvance(pool, {
    sessionId: target.owner.sessionId, advanceId: requested.id, expectedVersion: requested.version,
    decision: "approve", idempotencyKey: randomUUID()
  });
}

async function beginApp(client: TenantClient): Promise<number> {
  await client.query("BEGIN");
  await client.query("SET LOCAL ROLE bm_app");
  const pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
  if (pid === undefined) throw new Error("Application backend PID missing.");
  return pid;
}

async function beginInspector(client: TenantClient): Promise<number> {
  await client.query("BEGIN");
  const pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
  if (pid === undefined) throw new Error("Inspector backend PID missing.");
  return pid;
}

async function expectBlocked(
  waitingPid: number,
  blockerPid: number,
  completed?: () => Outcome<unknown> | undefined,
  label = "race"
): Promise<void> {
  let last: unknown;
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const row = (await inspector.query<{ blockers: number[]; wait_event_type: string | null }>(
      `SELECT pg_blocking_pids(pid) AS blockers, wait_event_type FROM pg_stat_activity WHERE pid=$1`, [waitingPid]
    )).rows[0];
    last = row;
    if (row?.blockers.includes(blockerPid) === true) return;
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
  }
  const early = completed?.();
  const earlyDescription = early === undefined ? "not observed" : early.status === "fulfilled"
    ? "fulfilled early"
    : `rejected early: ${String(early.reason)}`;
  throw new Error(
    `${label}: backend ${waitingPid} did not block behind ${blockerPid}: ${JSON.stringify(last)}; outcome ${earlyDescription}`
  );
}

async function allocation(
  client: TenantClient, target: Fixture, payment: Payout, amount: string,
  key: string, advanceId?: string, sessionId = target.owner.sessionId
): Promise<unknown> {
  if (payment.economicEventId === null) throw new Error("Missing payment event id.");
  return (await client.query<{ result: unknown }>(
    `SELECT bm.allocate_recorded_payment($1,NULL,$2,$3,$4,$5,$6,'USD',NULL,$7,$8) AS result`,
    [sessionId, target.locationId, employeeLocation(target), payment.economicEventId,
      payment.version, amount, advanceId ?? null, key]
  )).rows[0]?.result;
}

async function repayment(
  client: TenantClient, target: Fixture, advanceId: string, amount: string, key: string
): Promise<unknown> {
  return (await client.query<{ result: unknown }>(
    `SELECT bm.record_advance_repayment($1,NULL,$2,$3,'USD',$4::timestamptz,$5) AS result`,
    [target.owner.sessionId, advanceId, amount, "2026-09-23T17:00:00Z", key]
  )).rows[0]?.result;
}

async function reverseRepayment(
  client: TenantClient, target: Fixture, repaymentId: string, key: string
): Promise<unknown> {
  return (await client.query<{ result: unknown }>(
    "SELECT bm.reverse_advance_repayment($1,NULL,$2,$3,$4) AS result",
    [target.owner.sessionId, repaymentId, "Correcting duplicate receipt", key]
  )).rows[0]?.result;
}

async function effects(target: Fixture, advanceId?: string, payoutId?: string) {
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [target.tenantId]);
    const row = (await client.query<{
    allocations: string; allocated: string; repayments: string; repaid: string;
    revisions: string; audits: string; outbox: string; commands: string;
  }>(
    `SELECT
       (SELECT count(*) FROM bm.payroll_payment_allocations WHERE tenant_id=$1 AND ($2::uuid IS NULL OR advance_id=$2))::text AS allocations,
       (SELECT COALESCE(sum(amount_minor_units),0) FROM bm.payroll_payment_allocations WHERE tenant_id=$1 AND status='active' AND ($2::uuid IS NULL OR advance_id=$2))::text AS allocated,
       (SELECT count(*) FROM bm.payroll_advance_repayments WHERE tenant_id=$1 AND ($2::uuid IS NULL OR advance_id=$2))::text AS repayments,
       (SELECT COALESCE(sum(amount_minor_units) FILTER (WHERE reversed_at IS NULL),0) FROM bm.payroll_advance_repayments WHERE tenant_id=$1 AND ($2::uuid IS NULL OR advance_id=$2))::text AS repaid,
       (SELECT count(*) FROM bm.payroll_advance_revisions WHERE tenant_id=$1 AND ($2::uuid IS NULL OR advance_id=$2))::text AS revisions,
       (SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1 AND ($3::uuid IS NULL OR record_id=$3 OR record_id=$2))::text AS audits,
       (SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1 AND ($3::uuid IS NULL OR aggregate_id=$3 OR aggregate_id=$2))::text AS outbox,
       (SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1)::text AS commands`,
      [target.tenantId, advanceId ?? null, payoutId ?? null]
    )).rows[0];
    await client.query("COMMIT");
    return row;
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

async function advanceState(target: Fixture, advanceId: string) {
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [target.tenantId]);
    const row = (await client.query<{ state: string; version: number }>(
      "SELECT state,version FROM bm.payroll_advances WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, advanceId]
    )).rows[0];
    await client.query("COMMIT");
    return row;
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

async function withClients(
  action: (first: TenantClient, second: TenantClient, firstPid: number, secondPid: number) => Promise<void>
): Promise<void> {
  const first = await pool.connect();
  const second = await pool.connect();
  try {
    const firstPid = await beginApp(first);
    const secondPid = await beginApp(second);
    await action(first, second, firstPid, secondPid);
  } finally {
    await first.query("ROLLBACK").catch(() => undefined);
    await second.query("ROLLBACK").catch(() => undefined);
    first.release();
    second.release();
  }
}

afterAll(async () => Promise.all([pool.end(), inspector.end()]));

describe("BM-016 deterministic concurrency", () => {
  it("caps competing allocations by one payout and by one advance in both command orders", async () => {
    for (const reverseOrder of [false, true]) {
      const target = await fixture(`allocation-cap-${reverseOrder}`);
      const advance = await approvedAdvance(target, "100");
      const onePayment = await payout(target, "100");
      await withClients(async (first, second, firstPid, secondPid) => {
        const winner = reverseOrder ? "50" : "60";
        const loser = reverseOrder ? "60" : "50";
        expect(await allocation(first, target, onePayment, winner, randomUUID(), advance.id)).toBeDefined();
        const waiting = observed(allocation(second, target, onePayment, loser, randomUUID(), advance.id));
        await expectBlocked(secondPid, firstPid);
        await first.query("COMMIT");
        expect((await waiting).status).toBe("rejected");
        await second.query("ROLLBACK");
      });
      expect(await effects(target, advance.id, onePayment.id)).toMatchObject({ allocations: "1", allocated: reverseOrder ? "50" : "60" });

      const otherAdvance = await approvedAdvance(target, "100");
      const firstPayout = await payout(target, "100");
      const secondPayout = await payout(target, "100");
      await withClients(async (first, second, firstPid, secondPid) => {
        expect(await allocation(first, target, reverseOrder ? secondPayout : firstPayout, "60", randomUUID(), otherAdvance.id)).toBeDefined();
        const waiting = observed(allocation(second, target, reverseOrder ? firstPayout : secondPayout, "50", randomUUID(), otherAdvance.id));
        await expectBlocked(secondPid, firstPid);
        await first.query("COMMIT");
        expect((await waiting).status).toBe("rejected");
        await second.query("ROLLBACK");
      });
      expect(await effects(target, otherAdvance.id)).toMatchObject({ allocations: "1", allocated: "60" });
    }
  });

  it("serializes allocation against payout correction and cancellation in both orderings", async () => {
    for (const firstKind of ["allocation", "mutation"] as const) {
      const target = await fixture(`payout-correction-${firstKind}`);
      const advance = await approvedAdvance(target, "100");
      const payment = await payout(target, "100");
      if (payment.revisionId === undefined) throw new Error("Missing payout revision id.");
      await withClients(async (first, second, firstPid, secondPid) => {
        const correction = (client: TenantClient) => client.query(
          `SELECT bm.correct_payout($1,NULL,$2,$3,$4,NULL,$5::timestamptz,0::smallint,'',ARRAY[]::uuid[],
             'Cash','Payroll','USD','50',NULL,NULL,NULL,NULL,$6,$7) AS result`,
          [target.owner.sessionId, target.locationId, payment.id, payment.version,
            payment.occurredAt, employeeLocation(target), randomUUID()]
        );
        if (firstKind === "allocation") {
          await allocation(first, target, payment, "60", randomUUID(), advance.id);
          const waiting = observed(correction(second));
          await expectBlocked(secondPid, firstPid);
          await first.query("COMMIT");
          expect((await waiting).status).toBe("rejected");
        } else {
          await correction(first);
          const waiting = observed(allocation(second, target, payment, "40", randomUUID(), advance.id));
          await expectBlocked(secondPid, firstPid);
          await first.query("COMMIT");
          expect((await waiting).status).toBe("rejected");
        }
        await second.query("ROLLBACK");
      });
      expect(await effects(target, advance.id, payment.id)).toMatchObject({ allocations: firstKind === "allocation" ? "1" : "0" });

      const cancellationTarget = await fixture(`payout-cancel-${firstKind}`);
      const cancellationAdvance = await approvedAdvance(cancellationTarget, "100");
      const cancellationPayment = await payout(cancellationTarget, "100");
      await withClients(async (first, second, firstPid, secondPid) => {
        const cancel = (client: TenantClient) => client.query(
          "SELECT bm.cancel_payout($1,NULL,$2,$3,$4,NULL,$5,$6) AS result",
          [cancellationTarget.owner.sessionId, cancellationTarget.locationId, cancellationPayment.id,
            cancellationPayment.version, "Recorded in error", randomUUID()]
        );
        if (firstKind === "allocation") {
          await allocation(first, cancellationTarget, cancellationPayment, "60", randomUUID(), cancellationAdvance.id);
          const waiting = observed(cancel(second));
          await expectBlocked(secondPid, firstPid);
          await first.query("COMMIT");
          expect((await waiting).status).toBe("rejected");
        } else {
          await cancel(first);
          const waiting = observed(allocation(second, cancellationTarget, cancellationPayment, "60", randomUUID(), cancellationAdvance.id));
          await expectBlocked(secondPid, firstPid);
          await first.query("COMMIT");
          expect((await waiting).status).toBe("rejected");
        }
        await second.query("ROLLBACK");
      });
      expect(await effects(cancellationTarget, cancellationAdvance.id, cancellationPayment.id))
        .toMatchObject({ allocations: firstKind === "allocation" ? "1" : "0" });
    }
  });

  it("caps competing repayments and applies a competing reversal exactly once", async () => {
    for (const reverseOrder of [false, true]) {
      const target = await fixture(`repayment-${reverseOrder}`);
      const advance = await approvedAdvance(target, "100");
      const payment = await payout(target, "100");
      await allocateRecordedPayment(pool, {
        sessionId: target.owner.sessionId, locationId: target.locationId,
        employeeLocationId: employeeLocation(target), paymentEventId: payment.economicEventId ?? "",
        expectedPaymentVersion: payment.version, amount: { currency: "USD", minorUnits: "100" },
        advanceId: advance.id, idempotencyKey: randomUUID()
      });
      await withClients(async (first, second, firstPid, secondPid) => {
        const winner = reverseOrder ? "50" : "60";
        const loser = reverseOrder ? "60" : "50";
        await repayment(first, target, advance.id, winner, randomUUID());
        const waiting = observed(repayment(second, target, advance.id, loser, randomUUID()));
        await expectBlocked(secondPid, firstPid);
        await first.query("COMMIT");
        expect((await waiting).status).toBe("rejected");
        await second.query("ROLLBACK");
      });
      expect(await effects(target, advance.id)).toMatchObject({ repayments: "1", repaid: reverseOrder ? "50" : "60" });
    }

    const target = await fixture("reversal-once");
    const advance = await approvedAdvance(target, "100");
    const payment = await payout(target, "100");
    await allocateRecordedPayment(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationId,
      employeeLocationId: employeeLocation(target), paymentEventId: payment.economicEventId ?? "",
      expectedPaymentVersion: payment.version, amount: { currency: "USD", minorUnits: "100" },
      advanceId: advance.id, idempotencyKey: randomUUID()
    });
    const recorded = await recordAdvanceRepayment(pool, {
      sessionId: target.owner.sessionId, advanceId: advance.id,
      amount: { currency: "USD", minorUnits: "60" }, actualRepaymentAt: "2026-09-23T17:00:00Z",
      idempotencyKey: randomUUID()
    });
    await withClients(async (first, second, firstPid, secondPid) => {
      await reverseRepayment(first, target, recorded.id, randomUUID());
      const waiting = observed(reverseRepayment(second, target, recorded.id, randomUUID()));
      await expectBlocked(secondPid, firstPid);
      await first.query("COMMIT");
      expect((await waiting).status).toBe("rejected");
      await second.query("ROLLBACK");
    });
    expect(await effects(target, advance.id)).toMatchObject({ repayments: "1", repaid: "0" });
  });

  it("serializes advance decision against own cancellation and allocation", async () => {
    for (const firstKind of ["decision", "cancellation"] as const) {
      const target = await fixture(`decision-cancel-${firstKind}`);
      const requested = await requestOwnAdvance(pool, {
        sessionId: target.employee.sessionId, employeeLocationId: employeeLocation(target),
        amount: { currency: "USD", minorUnits: "100" }, requestedDate: "2026-09-24", idempotencyKey: randomUUID()
      });
      await withClients(async (first, second, firstPid, secondPid) => {
        const decision = (client: TenantClient) => client.query(
          "SELECT bm.decide_employee_advance($1,NULL,$2,$3,'approve','',$4) AS result",
          [target.owner.sessionId, requested.id, requested.version, randomUUID()]
        );
        const cancellation = (client: TenantClient) => client.query(
          "SELECT bm.cancel_own_advance($1,$2,$3,'No longer needed',$4) AS result",
          [target.employee.sessionId, requested.id, requested.version, randomUUID()]
        );
        await (firstKind === "decision" ? decision(first) : cancellation(first));
        const waiting = observed(firstKind === "decision" ? cancellation(second) : decision(second));
        await expectBlocked(secondPid, firstPid);
        await first.query("COMMIT");
        expect((await waiting).status).toBe("rejected");
        await second.query("ROLLBACK");
      });
      const state = await advanceState(target, requested.id);
      expect(state).toEqual({ state: firstKind === "decision" ? "approved" : "cancelled", version: 2 });
      expect((await effects(target, requested.id)).revisions).toBe("2");
    }

    for (const firstKind of ["decision", "allocation"] as const) {
      const target = await fixture(`decision-allocation-${firstKind}`);
      const requested = await requestOwnAdvance(pool, {
        sessionId: target.employee.sessionId, employeeLocationId: employeeLocation(target),
        amount: { currency: "USD", minorUnits: "100" }, requestedDate: "2026-09-24", idempotencyKey: randomUUID()
      });
      const payment = await payout(target, "100");
      await withClients(async (first, second, firstPid, secondPid) => {
        const decision = (client: TenantClient) => client.query(
          "SELECT bm.decide_employee_advance($1,NULL,$2,$3,'approve','',$4) AS result",
          [target.owner.sessionId, requested.id, requested.version, randomUUID()]
        );
        if (firstKind === "decision") {
          await decision(first);
          const waiting = observed(allocation(second, target, payment, "100", randomUUID(), requested.id));
          await expectBlocked(secondPid, firstPid);
          await first.query("COMMIT");
          const outcome = await waiting;
          if (outcome.status === "fulfilled") {
            await second.query("COMMIT");
          } else {
            await second.query("ROLLBACK");
            await allocateRecordedPayment(pool, {
              sessionId: target.owner.sessionId, locationId: target.locationId,
              employeeLocationId: employeeLocation(target), paymentEventId: payment.economicEventId ?? "",
              expectedPaymentVersion: payment.version, amount: { currency: "USD", minorUnits: "100" },
              advanceId: requested.id, idempotencyKey: randomUUID()
            });
          }
        } else {
          const waitingAllocation = observed(allocation(first, target, payment, "100", randomUUID(), requested.id));
          const result = await waitingAllocation;
          expect(result.status).toBe("rejected");
          await first.query("ROLLBACK");
          expect((await observed(decision(second))).status).toBe("fulfilled");
          await second.query("COMMIT");
        }
      });
      expect(await effects(target, requested.id)).toMatchObject({ allocations: firstKind === "decision" ? "1" : "0" });
    }
  });

  it("linearizes successful replay with owner and delegated-manager authority invalidation", async () => {
    for (const actorKind of ["owner", "manager"] as const) {
      for (const invalidationFirst of [true, false]) {
        const target = await fixture(`authority-${actorKind}-${invalidationFirst}`);
        const actor = actorKind === "owner" ? target.owner : await manager(target, `authority-manager-${invalidationFirst}`);
        const advance = await approvedAdvance(target, "100");
        const payment = await payout(target, "100");
        const key = randomUUID();
        await allocateRecordedPayment(pool, {
          sessionId: actor.sessionId, locationId: target.locationId,
          employeeLocationId: employeeLocation(target), paymentEventId: payment.economicEventId ?? "",
          expectedPaymentVersion: payment.version, amount: { currency: "USD", minorUnits: "40" },
          advanceId: advance.id, idempotencyKey: key
        });
        const replayClient = await pool.connect();
        const invalidator = await inspector.connect();
        let replayOutcome: Promise<Outcome<unknown>> | undefined;
        let invalidationOutcome: Promise<Outcome<unknown>> | undefined;
        let completedReplay: Outcome<unknown> | undefined;
        let completedInvalidation: Outcome<unknown> | undefined;
        try {
          const replayPid = await beginApp(replayClient);
          const invalidatorPid = await beginInspector(invalidator);
          await invalidator.query("SELECT set_config('app.tenant_id',$1,true)", [target.tenantId]);
          const managerAuthorityId = actorKind === "manager"
            ? (await invalidator.query<{ id: string }>(
              `SELECT (bm.resolve_operations_authority(
                 $1,$2,$3,'manager',NULL,$4,'create',ARRAY['payroll'],true,statement_timestamp()
               )->'authorityPath'->>-1)::uuid AS id`,
              [target.tenantId, actor.userId, actor.membershipId, target.locationId]
            )).rows[0]?.id
            : undefined;
          if (actorKind === "manager" && managerAuthorityId === undefined) {
            throw new Error("Canonical delegated-manager payroll authority path was not resolved.");
          }
          const invalidate = async () => {
            const result = actorKind === "owner"
              ? await invalidator.query("UPDATE bm_auth.users SET status='suspended' WHERE id=$1", [actor.userId])
              : await invalidator.query(
              "UPDATE bm.permission_grants SET revoked_at=transaction_timestamp(),version=version+1 WHERE tenant_id=$1 AND id=$2",
              [target.tenantId, managerAuthorityId]
            );
            expect(result.rowCount).toBe(1);
            return result;
          };
          if (invalidationFirst) {
            await invalidate();
            replayOutcome = observed(allocation(replayClient, target, payment, "40", key, advance.id, actor.sessionId));
            void replayOutcome.then((outcome) => { completedReplay = outcome; });
            await expectBlocked(replayPid, invalidatorPid, () => completedReplay,
              `${actorKind} invalidation-first`);
            await invalidator.query("COMMIT");
            expect((await replayOutcome).status).toBe("rejected");
            await replayClient.query("ROLLBACK");
          } else {
            expect(await allocation(replayClient, target, payment, "40", key, advance.id, actor.sessionId)).toBeDefined();
            invalidationOutcome = observed(invalidate());
            void invalidationOutcome.then((outcome) => { completedInvalidation = outcome; });
            await expectBlocked(invalidatorPid, replayPid, () => completedInvalidation,
              `${actorKind} replay-first`);
            await replayClient.query("COMMIT");
            expect((await invalidationOutcome).status).toBe("fulfilled");
            await invalidator.query("COMMIT");
          }
        } finally {
          if (replayOutcome !== undefined) await replayOutcome;
          if (invalidationOutcome !== undefined) await invalidationOutcome;
          await replayClient.query("ROLLBACK").catch(() => undefined);
          await invalidator.query("ROLLBACK").catch(() => undefined);
          replayClient.release();
          invalidator.release();
        }
        expect(await effects(target, advance.id)).toMatchObject({ allocations: "1", allocated: "40" });
      }
    }
  });
});
