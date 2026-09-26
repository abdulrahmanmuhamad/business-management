import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createPayout,
  createPermanentVendor,
  createTenantFoundation,
  getPermanentVendor,
  getPayout,
  listPermanentVendors,
  listPayouts,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  withTenantTransaction
} from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) {
  throw new Error("BM-013 integration tests require isolated test database URLs.");
}
const pool = createDatabasePool(runtimeUrl);
const inspector = createDatabasePool(migrationUrl);

async function session(userId: string, tenantId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',
             statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenantId]
  );
  return id;
}

async function fixture(label: string) {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  const locationB = randomUUID();
  const locationC = randomUUID();
  await createTenantFoundation(pool, {
    tenantId, legalEntityId, locationId,
    tenantName: `${label} tenant`, legalEntityName: `${label} entity`,
    locationName: `${label} location`, locationType: "gas_station",
    timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
    pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
  });
  await inspector.query(
    `INSERT INTO bm.locations
       (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
        currency_precision,pnc_window_cutoff,business_day_cutoff)
     VALUES ($1,$2,$4,$5,'gas_station','America/New_York','USD',2,'22:00','04:00'),
            ($1,$3,$4,$6,'restaurant','America/New_York','USD',2,'22:00','04:00')`,
    [tenantId, locationB, locationC, legalEntityId,
      `${label} second location`, `${label} third location`]
  );
  const userId = await provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`, name: `${label} owner`, emailVerified: true
  });
  const membershipId = await provisionTenantPrimaryOwner(pool, tenantId, userId);
  return { tenantId, legalEntityId, locationId, locationB, locationC, userId, membershipId,
    sessionId: await session(userId, tenantId) };
}

async function queue(statement: string, values: readonly unknown[]): Promise<void> {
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

function payoutInput(target: Awaited<ReturnType<typeof fixture>>, occurredAt: string) {
  return {
    sessionId: target.sessionId, locationId: target.locationId, occurredAt,
    shiftAssignmentId: null, method: "Cash" as const,
    purpose: "Owner Expense" as const,
    amount: { currency: "USD", minorUnits: "9007199254740993" },
    idempotencyKey: randomUUID()
  };
}

async function payrollSubject(
  target: Awaited<ReturnType<typeof fixture>>,
  options: { locationId?: string; activeFrom?: string; activeUntil?: string } = {}
) {
  const userId = await provisionIdentity(pool, {
    email: `subject-${randomUUID()}@example.test`, name: "Payroll subject", emailVerified: true
  });
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId, actorUserId: target.userId,
    subjectUserId: userId, role: "employee", idempotencyKey: randomUUID()
  });
  const assignmentId = await assignLocation(pool, {
    tenantId: target.tenantId, actorUserId: target.userId,
    membershipId, locationId: options.locationId ?? target.locationId,
    role: "employee", activeFrom: options.activeFrom ?? "2020-01-01",
    activeUntil: options.activeUntil, idempotencyKey: randomUUID()
  });
  await inspector.query(
    `UPDATE bm.tenant_memberships
        SET activated_at='2020-01-01T00:00:00Z', updated_at=statement_timestamp()
      WHERE tenant_id=$1 AND id=$2`,
    [target.tenantId, membershipId]
  );
  return { userId, membershipId, assignmentId };
}

async function vendorState(tenantId: string) {
  return (await inspector.query<{
    vendors: number; links: number; vendor_facts: number; binding_facts: number;
    commands: number; audits: number; outbox: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM bm.permanent_vendors WHERE tenant_id=$1) AS vendors,
       (SELECT count(*)::int FROM bm.permanent_vendor_locations WHERE tenant_id=$1) AS links,
       (SELECT count(*)::int FROM bm.permanent_vendor_lifecycle_facts WHERE tenant_id=$1) AS vendor_facts,
       (SELECT count(*)::int FROM bm.permanent_vendor_location_lifecycle_facts WHERE tenant_id=$1) AS binding_facts,
       (SELECT count(*)::int FROM bm.idempotency_records
         WHERE tenant_id=$1 AND operation='operations.vendor.create') AS commands,
       (SELECT count(*)::int FROM bm.audit_events
         WHERE tenant_id=$1 AND action='operations.vendor.created') AS audits,
       (SELECT count(*)::int FROM bm.outbox_events
         WHERE tenant_id=$1 AND aggregate_type='vendor') AS outbox`
    , [tenantId])).rows[0];
}

async function payoutEffects(tenantId: string) {
  return (await inspector.query<{
    payouts: number; audits: number; outbox: number; economic_events: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM bm.operation_records WHERE tenant_id=$1 AND kind='payout') AS payouts,
       (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1 AND action='operations.payout.created') AS audits,
       (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_type='payout') AS outbox,
       (SELECT count(*)::int FROM bm.economic_events WHERE tenant_id=$1) AS economic_events`,
    [tenantId]
  )).rows[0];
}

afterAll(async () => { await pool.end(); await inspector.end(); });

describe("BM-013 Foundation follow-up", () => {
  it("returns a stable empty payout snapshot before the first payout exists", async () => {
    const target = await fixture("empty-payout-day");
    const before = await payoutEffects(target.tenantId);

    const page = await listPayouts(pool, {
      sessionId: target.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      limit: 25
    });

    expect(page).toMatchObject({
      snapshotId: expect.any(String),
      asOf: expect.any(String),
      items: [],
      hasMore: false,
      nextKey: null
    });
    expect(await payoutEffects(target.tenantId)).toEqual(before);

    const created = await createPayout(pool, payoutInput(target, "2026-09-17T12:00:00-04:00"));
    expect(created).toMatchObject({ version: 1, businessDate: "2026-09-17" });
    const fresh = await listPayouts(pool, {
      sessionId: target.sessionId,
      locationId: target.locationId,
      businessDate: "2026-09-17",
      limit: 25
    });
    expect(fresh.items).toHaveLength(1);
    expect(fresh.items[0]).toMatchObject({ id: created.id });

    const concurrentTarget = await fixture("concurrent-empty-payout-day");
    const [concurrentPage, concurrentCreated] = await Promise.all([
      listPayouts(pool, {
        sessionId: concurrentTarget.sessionId,
        locationId: concurrentTarget.locationId,
        businessDate: "2026-09-18",
        limit: 25
      }),
      createPayout(pool, payoutInput(concurrentTarget, "2026-09-18T12:00:00-04:00"))
    ]);
    expect(concurrentPage.items).toSatisfy((items: readonly unknown[]) => items.length <= 1);
    expect((await listPayouts(pool, {
      sessionId: concurrentTarget.sessionId,
      locationId: concurrentTarget.locationId,
      businessDate: "2026-09-18",
      limit: 25
    })).items).toContainEqual(expect.objectContaining({ id: concurrentCreated.id }));
  });

  it("enforces tenant-wide normalized identity atomically without exposing it", async () => {
    const target = await fixture("identity");
    const command = {
      sessionId: target.sessionId, pathLocationId: target.locationId,
      name: "  ＡＣＭＥ\tSupply  ", locationIds: [target.locationId]
    };
    const created = await createPermanentVendor(pool, {
      ...command, idempotencyKey: randomUUID()
    });
    expect(created).toEqual({
      id: expect.any(String), version: 1, name: "ＡＣＭＥ\tSupply",
      locationBindings: [{ locationId: target.locationId }]
    });
    expect(JSON.stringify(created)).not.toContain("normalized");
    await expect(createPermanentVendor(pool, {
      ...command, name: "acme\n supply", idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM409", conflictKind: "STATE_CONFLICT" });
    const concurrent = await Promise.allSettled([
      createPermanentVendor(pool, { ...command, name: "Unique Vendor", idempotencyKey: randomUUID() }),
      createPermanentVendor(pool, { ...command, name: "unique  vendor", idempotencyKey: randomUUID() })
    ]);
    expect(concurrent.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(concurrent.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await getPermanentVendor(pool, {
      sessionId: target.sessionId, pathLocationId: target.locationId, vendorId: created.id
    })).toEqual(created);
    expect((await listPermanentVendors(pool, {
      sessionId: target.sessionId, pathLocationId: target.locationId
    })).items).toContainEqual(created);
    const stored = await inspector.query<{ normalized_name: string }>(
      "SELECT normalized_name FROM bm.permanent_vendors WHERE tenant_id=$1 AND id=$2",
      [target.tenantId, created.id]
    );
    expect(stored.rows).toEqual([{ normalized_name: "acme supply" }]);
  });

  it.each([
    ["identical", ["A"], ["A"]],
    ["overlapping", ["A", "B"], ["B", "C"]],
    ["disjoint", ["A"], ["B"]]
  ] as const)("rejects sequential distinct-key %s bindings without partial state", async (
    relationship, firstLabels, secondLabels
  ) => {
    const target = await fixture(`sequential-${relationship}`);
    const locations = { A: target.locationId, B: target.locationB, C: target.locationC };
    const firstLocationIds = firstLabels.map((label) => locations[label]);
    const secondLocationIds = secondLabels.map((label) => locations[label]);
    const first = await createPermanentVendor(pool, {
      sessionId: target.sessionId, pathLocationId: firstLocationIds[0],
      name: `Matrix ${relationship}`, locationIds: firstLocationIds,
      idempotencyKey: randomUUID()
    });
    await expect(createPermanentVendor(pool, {
      sessionId: target.sessionId, pathLocationId: secondLocationIds[0],
      name: `  MATRIX\t${relationship.toUpperCase()}  `, locationIds: secondLocationIds,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM409", conflictKind: "STATE_CONFLICT" });
    expect(first.locationBindings.map((binding) => binding.locationId).sort())
      .toEqual([...firstLocationIds].sort());
    expect(await vendorState(target.tenantId)).toEqual({
      vendors: 1, links: firstLocationIds.length, vendor_facts: 1,
      binding_facts: firstLocationIds.length, commands: 1, audits: 1, outbox: 0
    });
  });

  it.each([
    ["identical", ["A"], ["A"]],
    ["overlapping", ["A", "B"], ["B", "C"]],
    ["disjoint", ["A"], ["B"]]
  ] as const)("serializes concurrent distinct-key %s bindings without merge", async (
    relationship, firstLabels, secondLabels
  ) => {
    const target = await fixture(`concurrent-${relationship}`);
    const locations = { A: target.locationId, B: target.locationB, C: target.locationC };
    const attempts = [firstLabels, secondLabels].map((labels, index) => {
      const locationIds = labels.map((label) => locations[label]);
      return {
        sessionId: target.sessionId, pathLocationId: locationIds[0],
        name: index === 0 ? `Race ${relationship}` : ` RACE  ${relationship.toUpperCase()} `,
        locationIds, idempotencyKey: randomUUID()
      };
    });
    const results = await Promise.allSettled(attempts.map((attempt) =>
      createPermanentVendor(pool, attempt)
    ));
    const successes = results.filter((result) => result.status === "fulfilled");
    const conflicts = results.filter((result) => result.status === "rejected");
    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      status: "rejected", reason: { code: "BM409", conflictKind: "STATE_CONFLICT" }
    });
    const winner = successes[0];
    if (winner?.status !== "fulfilled") throw new Error("Expected one vendor winner.");
    const winningAttempt = attempts.find((attempt) =>
      [...attempt.locationIds].sort().join() ===
      winner.value.locationBindings.map((binding) => binding.locationId).sort().join()
    );
    expect(winningAttempt).toBeDefined();
    expect(await vendorState(target.tenantId)).toEqual({
      vendors: 1, links: winningAttempt?.locationIds.length, vendor_facts: 1,
      binding_facts: winningAttempt?.locationIds.length, commands: 1, audits: 1, outbox: 0
    });
  });

  it("distinguishes idempotent replay, changed payload, and cross-tenant identity", async () => {
    const target = await fixture("conflict-kinds");
    const other = await fixture("conflict-other-tenant");
    const key = randomUUID();
    const command = {
      sessionId: target.sessionId, pathLocationId: target.locationId,
      name: "Shared identity", locationIds: [target.locationId], idempotencyKey: key
    };
    const first = await createPermanentVendor(pool, command);
    await expect(createPermanentVendor(pool, command)).resolves.toEqual(first);
    await expect(createPermanentVendor(pool, { ...command, name: "Changed payload" }))
      .rejects.toMatchObject({ code: "BM409", conflictKind: "IDEMPOTENCY_CONFLICT" });
    await expect(createPermanentVendor(pool, {
      sessionId: other.sessionId, pathLocationId: other.locationId,
      name: "shared identity", locationIds: [other.locationId], idempotencyKey: randomUUID()
    })).resolves.toMatchObject({ name: "shared identity" });
  });

  it("uses append-only lifecycle facts and preserves historical payout snapshots", async () => {
    const target = await fixture("lifecycle");
    const vendor = await createPermanentVendor(pool, {
      sessionId: target.sessionId, pathLocationId: target.locationId,
      name: "Lifecycle Vendor", locationIds: [target.locationId], idempotencyKey: randomUUID()
    });
    const payout = await createPayout(pool, {
      ...payoutInput(target, "2026-09-17T12:00:00-04:00"),
      purpose: "Vendor", vendor: { kind: "permanent", vendorId: vendor.id },
      invoiceNumber: "LIFE-1"
    });
    await queue(
      `INSERT INTO bm.permanent_vendor_lifecycle_facts
         (tenant_id,vendor_id,effective_at,state)
       VALUES ($1,$2,statement_timestamp(),'inactive')`,
      [target.tenantId, vendor.id]
    );
    expect(await getPermanentVendor(pool, {
      sessionId: target.sessionId, pathLocationId: target.locationId, vendorId: vendor.id
    })).toBeNull();
    expect((await listPermanentVendors(pool, {
      sessionId: target.sessionId, pathLocationId: target.locationId
    })).items).not.toContainEqual(vendor);
    await expect(createPayout(pool, {
      ...payoutInput(target, "2026-09-17T13:00:00-04:00"),
      purpose: "Vendor", vendor: { kind: "permanent", vendorId: vendor.id },
      invoiceNumber: "LIFE-2"
    })).rejects.toMatchObject({ code: "BM404" });
    expect(await getPayout(pool, {
      sessionId: target.sessionId, locationId: target.locationId, recordId: payout.id
    })).toMatchObject({ id: payout.id, vendor: { vendorId: vendor.id } });
    await expect(queue(
      "UPDATE bm.permanent_vendor_lifecycle_facts SET state='active' WHERE tenant_id=$1 AND vendor_id=$2",
      [target.tenantId, vendor.id]
    )).rejects.toMatchObject({ code: "42501" });
  });

  it("freezes payout traversal while allowing a fresh request to see later inserts", async () => {
    const target = await fixture("snapshot");
    await createPayout(pool, payoutInput(target, "2026-09-17T12:00:00-04:00"));
    await createPayout(pool, payoutInput(target, "2026-09-17T13:00:00-04:00"));
    const first = await listPayouts(pool, {
      sessionId: target.sessionId, locationId: target.locationId,
      businessDate: "2026-09-17", limit: 1
    });
    const later = await createPayout(pool, payoutInput(target, "2026-09-17T14:00:00-04:00"));
    const second = await listPayouts(pool, {
      sessionId: target.sessionId, locationId: target.locationId,
      businessDate: "2026-09-17", limit: 1,
      continuation: { snapshotId: first.snapshotId, asOf: first.asOf,
        after: first.nextKey ?? undefined }
    });
    expect([...first.items, ...second.items].map((item) => item.id)).not.toContain(later.id);
    expect((await listPayouts(pool, {
      sessionId: target.sessionId, locationId: target.locationId,
      businessDate: "2026-09-17", limit: 100
    })).items.map((item) => item.id)).toContain(later.id);
  });

  it("covers the complete historical/current Payroll eligibility matrix", async () => {
    const target = await fixture("payroll-matrix");
    const occurredAt = "2026-09-17T12:00:00-04:00";
    const validNow = await payrollSubject(target);
    const validInactive = await payrollSubject(target, { activeUntil: "2026-09-18" });
    await inspector.query(
      `UPDATE bm.tenant_memberships SET status='revoked', revoked_at='2026-09-18T16:00:00Z'
        WHERE tenant_id=$1 AND id=$2`, [target.tenantId, validInactive.membershipId]
    );
    const invalidNow = await payrollSubject(target, { activeFrom: "2026-09-18" });
    const invalidInactive = await payrollSubject(target, { activeUntil: "2026-09-16" });
    await inspector.query(
      `UPDATE bm.tenant_memberships SET status='revoked', revoked_at='2026-09-16T16:00:00Z'
        WHERE tenant_id=$1 AND id=$2`, [target.tenantId, invalidInactive.membershipId]
    );

    for (const [label, subject, allowed] of [
      ["valid then and active now", validNow, true],
      ["valid then and inactive now", validInactive, true],
      ["invalid then and active now", invalidNow, false],
      ["invalid then and inactive now", invalidInactive, false]
    ] as const) {
      const outcome = expect(createPayout(pool, {
        ...payoutInput(target, occurredAt), purpose: "Payroll",
        paySubjectId: subject.assignmentId
      }));
      if (allowed) await outcome.resolves.toMatchObject({ paySubjectId: subject.assignmentId });
      else await outcome.rejects.toMatchObject({ code: "BM404" });
      expect(label).toBeTruthy();
    }
  });

  it("supports final pay after membership and assignment end but rejects historical invalidity", async () => {
    const target = await fixture("payroll-final");
    const membershipEnded = await payrollSubject(target);
    await inspector.query(
      `UPDATE bm.tenant_memberships SET status='revoked', revoked_at='2026-09-18T00:00:00Z'
        WHERE tenant_id=$1 AND id=$2`, [target.tenantId, membershipEnded.membershipId]
    );
    const assignmentEnded = await payrollSubject(target, { activeUntil: "2026-09-18" });
    await inspector.query(
      `UPDATE bm.employee_location_assignments SET status='inactive'
        WHERE tenant_id=$1 AND id=$2`, [target.tenantId, assignmentEnded.assignmentId]
    );
    for (const subject of [membershipEnded, assignmentEnded]) {
      await expect(createPayout(pool, {
        ...payoutInput(target, "2026-09-17T12:00:00-04:00"),
        purpose: "Payroll", paySubjectId: subject.assignmentId
      })).resolves.toMatchObject({ paySubjectId: subject.assignmentId });
    }

    const future = await payrollSubject(target, { activeFrom: "2026-09-18" });
    const expired = await payrollSubject(target, { activeUntil: "2026-09-16" });
    const revoked = await payrollSubject(target);
    await inspector.query(
      `UPDATE bm.tenant_memberships SET status='revoked', revoked_at='2026-09-17T15:59:59Z'
        WHERE tenant_id=$1 AND id=$2`, [target.tenantId, revoked.membershipId]
    );
    const wrongLocation = await payrollSubject(target, { locationId: target.locationB });
    const foreign = await fixture("payroll-foreign");
    const foreignSubject = await payrollSubject(foreign);
    for (const assignmentId of [future.assignmentId, expired.assignmentId, revoked.assignmentId,
      wrongLocation.assignmentId, foreignSubject.assignmentId]) {
      await expect(createPayout(pool, {
        ...payoutInput(target, "2026-09-17T12:00:00-04:00"),
        purpose: "Payroll", paySubjectId: assignmentId
      })).rejects.toMatchObject({ code: "BM404" });
    }
  });

  it.each([
    ["local date before midnight", "2026-09-01T03:59:59Z", false],
    ["local midnight", "2026-09-01T04:00:00Z", true],
    ["spring pre-midnight", "2026-03-08T04:59:59Z", false],
    ["spring-forward before gap", "2026-03-08T06:59:59Z", true],
    ["spring-forward after gap", "2026-03-08T07:00:00Z", true],
    ["fall-back first 01:30", "2026-11-01T05:30:00Z", true],
    ["fall-back second 01:30", "2026-11-01T06:30:00Z", true]
  ] as const)("uses deterministic America/New_York boundary: %s", async (
    label, occurredAt, allowed
  ) => {
    const target = await fixture(`payroll-boundary-${label.replaceAll(" ", "-")}`);
    const localDate = occurredAt.startsWith("2026-03") ? "2026-03-08" :
      occurredAt.startsWith("2026-11") ? "2026-11-01" : "2026-09-01";
    const subject = await payrollSubject(target, { activeFrom: localDate, activeUntil: localDate });
    const outcome = expect(createPayout(pool, {
      ...payoutInput(target, occurredAt), purpose: "Payroll", paySubjectId: subject.assignmentId
    }));
    if (allowed) await outcome.resolves.toMatchObject({ paySubjectId: subject.assignmentId });
    else await outcome.rejects.toMatchObject({ code: "BM404" });
  });

  it("serializes lifecycle changes and applies only facts effective by occurrence", async () => {
    const target = await fixture("payroll-subject");
    const subject = await payrollSubject(target, {
      activeFrom: "2026-09-01", activeUntil: "2026-09-30"
    });
    const assignmentId = subject.assignmentId;
    await expect(createPayout(pool, {
      ...payoutInput(target, "2026-09-17T23:30:00-04:00"),
      purpose: "Payroll", paySubjectId: assignmentId
    })).resolves.toMatchObject({
      purpose: "Payroll", paySubjectId: assignmentId,
      amount: { minorUnits: "9007199254740993" }
    });
    await expect(createPayout(pool, {
      ...payoutInput(target, "2026-10-01T00:30:00-04:00"),
      purpose: "Payroll", paySubjectId: assignmentId
    })).rejects.toMatchObject({ code: "BM404" });

    let announceLock: (() => void) | undefined;
    const lockHeld = new Promise<void>((resolveLock) => { announceLock = resolveLock; });
    let releaseUpdate: (() => void) | undefined;
    const updateGate = new Promise<void>((resolveUpdate) => { releaseUpdate = resolveUpdate; });
    const inactivation = withTenantTransaction(pool, target.tenantId, async (client) => {
      await client.query(
        `UPDATE bm.employee_location_assignments
            SET status='inactive',version=version+1
          WHERE tenant_id=$1 AND id=$2`,
        [target.tenantId, assignmentId]
      );
      announceLock?.();
      await updateGate;
    });
    await lockHeld;
    let settled = false;
    const racingPayout = createPayout(pool, {
      ...payoutInput(target, "2026-09-18T12:00:00-04:00"),
      purpose: "Payroll", paySubjectId: assignmentId
    }).finally(() => { settled = true; });
    await delay(150);
    expect(settled).toBe(false);
    releaseUpdate?.();
    await inactivation;
    await expect(racingPayout).resolves.toMatchObject({ paySubjectId: assignmentId });

    const membershipRaceSubject = await payrollSubject(target, {
      activeFrom: "2026-09-01", activeUntil: "2026-09-30"
    });
    let announceMembershipLock: (() => void) | undefined;
    const membershipLockHeld = new Promise<void>((resolveLock) => {
      announceMembershipLock = resolveLock;
    });
    let releaseMembershipUpdate: (() => void) | undefined;
    const membershipUpdateGate = new Promise<void>((resolveUpdate) => {
      releaseMembershipUpdate = resolveUpdate;
    });
    const membershipInactivation = withTenantTransaction(pool, target.tenantId, async (client) => {
      await client.query(
        `UPDATE bm.tenant_memberships
            SET status='revoked',revoked_at=transaction_timestamp(),version=version+1
          WHERE tenant_id=$1 AND id=$2`,
        [target.tenantId, membershipRaceSubject.membershipId]
      );
      announceMembershipLock?.();
      await membershipUpdateGate;
    });
    await membershipLockHeld;
    let membershipPayoutSettled = false;
    const membershipRacingPayout = createPayout(pool, {
      ...payoutInput(target, "2026-09-18T12:00:00-04:00"),
      purpose: "Payroll", paySubjectId: membershipRaceSubject.assignmentId
    }).finally(() => { membershipPayoutSettled = true; });
    await delay(150);
    expect(membershipPayoutSettled).toBe(false);
    releaseMembershipUpdate?.();
    await membershipInactivation;
    await expect(membershipRacingPayout).resolves.toMatchObject({
      paySubjectId: membershipRaceSubject.assignmentId
    });

    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET active_until='2026-09-17',status='inactive',version=version+1
        WHERE tenant_id=$1 AND id=$2`, [target.tenantId, assignmentId]
    );
    await expect(createPayout(pool, {
      ...payoutInput(target, "2026-09-18T12:00:00-04:00"),
      purpose: "Payroll", paySubjectId: assignmentId
    })).rejects.toMatchObject({ code: "BM404" });
  });
});
