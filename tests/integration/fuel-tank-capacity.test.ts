import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import {
  applyLocationOperationsPreset, configureFuel,
  addTenantMembership, assignLocation, createDatabasePool, createTenantFoundation, discoverFuel, getFuelDay, getFuelTankCapacities, getFuelWorksheet, saveFuelDay,
  provisionIdentity, provisionTenantPrimaryOwner, setFuelTankCapacity
} from "@bm/database";

if (existsSync(".env")) process.loadEnvFile(".env");
if (process.env.TEST_DATABASE_URL === undefined || process.env.TEST_MIGRATION_DATABASE_URL === undefined) {
  throw new Error("Fuel tank capacity integration tests require isolated test database URLs.");
}
const runtime = createDatabasePool(process.env.TEST_DATABASE_URL);
const inspector = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL);
afterAll(async () => Promise.all([runtime.end(), inspector.end()]));

async function session(userId: string, tenantId: string): Promise<string> {
  const sessionId = randomUUID();
  await inspector.query(
    `INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [sessionId, userId, randomUUID().replaceAll("-", ""), tenantId]);
  return sessionId;
}

describe("Fuel tank sizes (migration 124)", () => {
  it("lets a location manager change fuel types and tank sizes", async () => {
    const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID(), ownerId = randomUUID(), managerId = randomUUID();
    await createTenantFoundation(runtime, { tenantId, legalEntityId, locationId, tenantName: "Synthetic manager tank tenant", legalEntityName: "Synthetic manager tank entity",
      locationName: "Synthetic manager tank station", locationType: "gas_station", timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
      pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00" });
    for (const [id, label] of [[ownerId, "owner"], [managerId, "manager"]] as const) {
      await provisionIdentity(runtime, { id, email: `${label}-${id}@example.invalid`, name: `Synthetic ${label}`, emailVerified: true });
    }
    await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
    const membershipId = await addTenantMembership(runtime, { tenantId, actorUserId: ownerId, subjectUserId: managerId, role: "manager", idempotencyKey: randomUUID() });
    await assignLocation(runtime, { tenantId, actorUserId: ownerId, membershipId, locationId, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    const owner = await session(ownerId, tenantId), manager = await session(managerId, tenantId);
    // The standard store-manager access the owner gives from People → Manage access.
    await applyLocationOperationsPreset(runtime, { sessionId: owner, locationId, membershipId, kind: "manager",
      includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
    const day = await getFuelDay(runtime, { sessionId: manager, locationId, businessDate: "2026-11-02" });
    expect(day.can_configure).toBe(true);
    const tank = day.columns[0]?.tank_id;
    if (!tank) throw new Error("Missing default tank");
    await expect(setFuelTankCapacity(runtime, { sessionId: manager, locationId, tankId: tank, capacityGallons: "8000", expectedVersion: 0 }))
      .resolves.toMatchObject({ capacity_gallons: "8000", version: 1 });
    // …and add a fuel type with its tank.
    const grade = await configureFuel(runtime, { sessionId: manager, locationId, kind: "grade", label: "Diesel", active: true,
      expectedVersion: 0, idempotencyKey: randomUUID() });
    await expect(configureFuel(runtime, { sessionId: manager, locationId, kind: "tank", gradeId: String(grade.id), label: "Diesel tank",
      active: true, expectedVersion: 0, idempotencyKey: randomUUID() })).resolves.toMatchObject({ label: "Diesel tank" });
  });

  it("lets owners set tank sizes, shows them to employees, and refuses employees and bad sizes", async () => {
    const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID(), ownerId = randomUUID(), employeeId = randomUUID();
    await createTenantFoundation(runtime, { tenantId, legalEntityId, locationId, tenantName: "Synthetic tank tenant", legalEntityName: "Synthetic tank entity",
      locationName: "Synthetic tank station", locationType: "gas_station", timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
      pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00" });
    for (const [id, label] of [[ownerId, "owner"], [employeeId, "employee"]] as const) {
      await provisionIdentity(runtime, { id, email: `${label}-${id}@example.invalid`, name: `Synthetic ${label}`, emailVerified: true });
    }
    await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
    const membershipId = await addTenantMembership(runtime, { tenantId, actorUserId: ownerId, subjectUserId: employeeId, role: "employee", idempotencyKey: randomUUID() });
    await assignLocation(runtime, { tenantId, actorUserId: ownerId, membershipId, locationId, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    const owner = await session(ownerId, tenantId), employee = await session(employeeId, tenantId);
    const config = await discoverFuel(runtime, { sessionId: owner, locationId, collection: "configuration", limit: 100 } as never) as { items: { id: string; kind: string; label: string }[] };
    const tank = config.items.find((item) => item.kind === "tank" && item.label === "Regular tank");
    if (!tank) throw new Error("Missing default Regular tank");

    expect(await getFuelTankCapacities(runtime, { sessionId: owner, locationId })).toEqual({ items: [], can_edit: true });
    await expect(setFuelTankCapacity(runtime, { sessionId: owner, locationId, tankId: tank.id, capacityGallons: "10000", expectedVersion: 0 }))
      .resolves.toMatchObject({ tank_id: tank.id, capacity_gallons: "10000", version: 1 });
    await expect(setFuelTankCapacity(runtime, { sessionId: owner, locationId, tankId: tank.id, capacityGallons: "12000.5", expectedVersion: 0 }))
      .rejects.toThrow(/stale/iu);
    await expect(setFuelTankCapacity(runtime, { sessionId: owner, locationId, tankId: tank.id, capacityGallons: "0", expectedVersion: 1 }))
      .rejects.toThrow(/invalid/iu);
    expect(await getFuelTankCapacities(runtime, { sessionId: employee, locationId }))
      .toEqual({ items: [{ tank_id: tank.id, capacity_gallons: "10000", version: 1 }], can_edit: false });
    await expect(setFuelTankCapacity(runtime, { sessionId: employee, locationId, tankId: tank.id, capacityGallons: "9000", expectedVersion: 1 }))
      .rejects.toThrow();
  });

  it("saves the whole day in one call: Sales is calculated and stored, deliveries are confirmed, changes need a reason", async () => {
    const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID(), ownerId = randomUUID(), employeeId = randomUUID();
    await createTenantFoundation(runtime, { tenantId, legalEntityId, locationId, tenantName: "Synthetic day tenant", legalEntityName: "Synthetic day entity",
      locationName: "Synthetic day station", locationType: "gas_station", timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
      pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00" });
    for (const [id, label] of [[ownerId, "owner"], [employeeId, "employee"]] as const) {
      await provisionIdentity(runtime, { id, email: `${label}-${id}@example.invalid`, name: `Synthetic ${label}`, emailVerified: true });
    }
    await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
    const membershipId = await addTenantMembership(runtime, { tenantId, actorUserId: ownerId, subjectUserId: employeeId, role: "employee", idempotencyKey: randomUUID() });
    await assignLocation(runtime, { tenantId, actorUserId: ownerId, membershipId, locationId, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    const owner = await session(ownerId, tenantId), employee = await session(employeeId, tenantId);
    const businessDate = "2026-11-02", occurredAt = "2026-11-02T17:00:00.000Z";
    const day = await getFuelDay(runtime, { sessionId: owner, locationId, businessDate });
    expect(day.columns.map((column) => column.grade_label)).toEqual(["Premium", "Regular"]);
    expect(day.can_configure).toBe(true);
    const regular = day.columns.find((column) => column.grade_label === "Regular");
    if (!regular) throw new Error("Missing Regular column");
    const saved = await saveFuelDay(runtime, { sessionId: owner, locationId, businessDate, shiftAssignmentId: null, occurredAt, reason: "",
      idempotencyKey: randomUUID(), changes: [
        { tank_id: regular.tank_id, kind: "closing", gallons: "6500" },
        { tank_id: regular.tank_id, kind: "opening", gallons: "8000" },
        { tank_id: regular.tank_id, kind: "delivery", gallons: "2000.5" }
      ] });
    const column = saved.columns.find((item) => item.tank_id === regular.tank_id);
    expect(column?.worksheet?.coverage).toBe("confirmed");
    expect(Object.fromEntries((column?.readings ?? []).map((reading) => [reading.kind, reading.gallons])))
      .toEqual({ opening: "8000", delivery: "2000.5", closing: "6500", sold: "3500.5" });
    expect(await getFuelWorksheet(runtime, { sessionId: owner, locationId, businessDate, gradeId: regular.grade_id, tankId: regular.tank_id }))
      .toMatchObject({ status: "complete", sold: "3500.5", over_short: "0" });

    // Changing a saved reading needs a reason; Sales follows.
    await expect(saveFuelDay(runtime, { sessionId: owner, locationId, businessDate, shiftAssignmentId: null, occurredAt, reason: "",
      idempotencyKey: randomUUID(), changes: [{ tank_id: regular.tank_id, kind: "opening", gallons: "8100" }] })).rejects.toThrow(/reason/iu);
    const corrected = await saveFuelDay(runtime, { sessionId: owner, locationId, businessDate, shiftAssignmentId: null, occurredAt,
      reason: "Synthetic recount", idempotencyKey: randomUUID(), changes: [{ tank_id: regular.tank_id, kind: "opening", gallons: "8100" }] });
    expect(corrected.columns.find((item) => item.tank_id === regular.tank_id)?.readings.find((reading) => reading.kind === "sold")?.gallons).toBe("3600.5");

    // An employee with no live shift cannot enter readings.
    await expect(saveFuelDay(runtime, { sessionId: employee, locationId, businessDate, shiftAssignmentId: null, occurredAt, reason: "",
      idempotencyKey: randomUUID(), changes: [{ tank_id: regular.tank_id, kind: "opening", gallons: "1" }] })).rejects.toThrow();
  });
});
