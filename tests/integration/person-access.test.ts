import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addTenantMembership, assignLocation, changeMembership, createDatabasePool, createEnrollmentInvitation, databaseErrorConstraint, getLocationAmountLimit,
  provisionIdentity, readBankAccounts, readCashTransfers, readNavigationCapabilities, readPersonAccess, resolvePolicyContext, setPersonAccess,
  type AccessArea, type AccessChoice, type PersonAccess } from "@bm/database";
import { authorize, type PermissionAction, type PermissionFeature } from "@bm/domain";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// Owner, 22 Dec 2026: People & access chooses what each person can use (migration 281).
if (existsSync(".env")) process.loadEnvFile(".env");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

let t: Awaited<ReturnType<typeof createPosMigrationTenant>>, owner = "", store = "", other = "";
interface Person { userId: string; id: string; sid: string }
async function session(userId: string, method: "passkey" | "email_otp" = "passkey"): Promise<string> {
  const id = randomUUID();
  await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours',$5,statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), t.tenantId, method]);
  return id;
}
async function person(role: "partner" | "manager" | "employee", stores: readonly string[] = [store], actor = t.owner.userId): Promise<Person> {
  const userId = await provisionIdentity(pool, { email: `access-${randomUUID()}@example.invalid`, name: `Access ${role}`, emailVerified: true });
  const id = await addTenantMembership(pool, { tenantId: t.tenantId, actorUserId: actor, subjectUserId: userId, role, idempotencyKey: randomUUID() });
  if (role !== "partner") for (const locationId of stores) {
    await assignLocation(pool, { tenantId: t.tenantId, actorUserId: actor, membershipId: id, locationId, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    // The test database starts new managers narrow (tests/support/narrow-managers.mjs); these need the real start.
    if (role === "manager") {
      await inspect.query("DELETE FROM bm.manager_access_off WHERE membership_id=$1 AND location_id=$2", [id, locationId]);
      await inspect.query("SELECT bm.manager_access_sync($1,$2,true)", [t.tenantId, id]);
    }
  }
  return { userId, id, sid: await session(userId) };
}
const read = (id: string, locationId: string | null = store, by = owner) => readPersonAccess(pool, { sessionId: by, membershipId: id, locationId });
const area = (access: PersonAccess, name: AccessArea) => { const found = access.areas.find(item => item.area === name); if (found === undefined) throw new Error(name); return found; };
async function save(id: string, changes: readonly [AccessArea, boolean, (readonly AccessChoice[])?][], locationId: string | null = store, by = owner) {
  return setPersonAccess(pool, { sessionId: by, membershipId: id, locationId, version: (await read(id, locationId, by)).version,
    changes: changes.map(([name, on, chosen]) => ({ area: name, on, chosen: chosen ?? [] })) });
}
async function refused(work: Promise<unknown>): Promise<string> {
  try { await work; } catch (error) { return databaseErrorConstraint(error) ?? (error as { code?: string }).code ?? "refused"; }
  return "allowed";
}
const can = async (who: Person, feature: PermissionFeature, action: PermissionAction, locationId = store) =>
  authorize({ grants: (await resolvePolicyContext(pool, who.userId, t.tenantId)).grants }, { locationId, feature, action, mutation: action !== "view" }).allowed;
/** The database's own rule, which every operations command goes through. */
async function dbCan(who: Person, role: string, action: string, locationId = store): Promise<boolean> {
  const row = await inspect.query<{ ok: boolean }>("SELECT (bm.resolve_operations_authority($1,$2,$3,$4,NULL,$5,$6,ARRAY['operations.*'],true,statement_timestamp())->>'allowed')::boolean ok",
    [t.tenantId, who.userId, who.id, role, locationId, action]);
  return row.rows[0]?.ok === true;
}
const dbPay = async (who: Person, role: string) => (await inspect.query<{ ok: boolean }>("SELECT bm.payroll_has_authority($1,$2,$3,$4,NULL,$5,'view') ok",
  [t.tenantId, who.userId, who.id, role, store])).rows[0]?.ok === true;

beforeAll(async () => {
  t = await createPosMigrationTenant(pool, `Access ${randomUUID().slice(0, 6)}`);
  store = t.locations[0]; other = t.locations[1]; owner = await session(t.owner.userId);
});

describe("what a person can use", () => {
  it("an employee starts with See, Add, Fix and Cancel; Choose narrows it for real, and the default comes back", async () => {
    const who = await person("employee", [store, other]);
    const start = await read(who.id);
    expect(area(start, "operations")).toMatchObject({ available: true, on: true, choices: ["see", "add", "fix", "cancel"], chosen: ["see", "add", "fix", "cancel"] });
    expect(start.areas.filter(item => item.available).map(item => item.area)).toEqual(["operations"]);
    const narrowed = await save(who.id, [["operations", true, ["see", "add"]]]);
    expect(area(narrowed, "operations").chosen).toEqual(["see", "add"]);
    expect([await dbCan(who, "employee", "create"), await dbCan(who, "employee", "edit"), await dbCan(who, "employee", "cancel")]).toEqual([true, false, false]);
    expect(await dbCan(who, "employee", "cancel", other)).toBe(true);
    await save(who.id, [["operations", false]]);
    expect(await dbCan(who, "employee", "view")).toBe(false);
    const back = await save(who.id, [["operations", true, ["see", "add", "fix", "cancel"]]]);
    expect(area(back, "operations")).toEqual(area(start, "operations"));
    expect(await dbCan(who, "employee", "cancel")).toBe(true);
    expect((await inspect.query("SELECT 1 FROM bm.person_access_limits WHERE membership_id=$1", [who.id])).rowCount).toBe(0);
  });

  it("an employee can never be given Approve, or an area that is for managers", async () => {
    const who = await person("employee");
    expect(await refused(save(who.id, [["operations", true, ["see", "approve"]]]))).toBe("person_access_invalid");
    expect(await refused(save(who.id, [["pay", true]]))).toBe("person_access_invalid");
    expect(await refused(save(who.id, [["operations", true, ["add"]]]))).toBe("person_access_invalid");
  });

  it("a manager's choices hold at that store only, survive a later sync, and cover the entry rules", async () => {
    const who = await person("manager", [store, other]);
    expect((await read(who.id)).areas.filter(item => item.on).map(item => item.area)).toEqual(["operations", "schedules", "pay", "cash", "reports", "team", "settings"]);
    await save(who.id, [["operations", true, ["see", "add", "fix", "cancel"]], ["reports", true, ["see"]]]);
    const check = async () => {
      expect([await dbCan(who, "manager", "edit"), await dbCan(who, "manager", "approve"), await dbCan(who, "manager", "approve", other)]).toEqual([true, false, true]);
      expect([await can(who, "financial_reports", "view"), await can(who, "financial_reports", "export"), await can(who, "financial_reports", "export", other)]).toEqual([true, false, true]);
    };
    await check();
    await inspect.query("SELECT bm.manager_access_sync($1,$2,true)", [t.tenantId, who.id]);
    await check();
    expect((await getLocationAmountLimit(pool, { sessionId: who.sid, locationId: store })).can_edit).toBe(false);
    expect((await getLocationAmountLimit(pool, { sessionId: who.sid, locationId: other })).can_edit).toBe(true);
    const off = await save(who.id, [["operations", false], ["cash", false], ["invite", true]]);
    expect([area(off, "operations").on, area(off, "cash").on, area(off, "invite").on, area(off, "schedules").on]).toEqual([false, false, true, true]);
    expect(await refused(readBankAccounts(pool, { sessionId: who.sid, locationId: store }))).toBe("cash_access");
    const on = await save(who.id, [["operations", true, ["see", "add", "fix", "cancel", "approve", "download", "setup"]]]);
    expect(area(on, "operations").chosen).toHaveLength(7);
    expect(await dbCan(who, "manager", "approve")).toBe(true);
  });

  it("switching Pay, Cash, POS or entry rules off for a partner really closes them", async () => {
    const who = await person("partner");
    expect((await read(who.id, null)).areas.filter(item => item.available).every(item => item.on)).toBe(true);
    expect(await dbPay(who, "partner")).toBe(true);
    expect((await readNavigationCapabilities(pool, who.sid, [store])).items[0]?.cash).toBe(true);
    const saved = await save(who.id, [["pay", false], ["cash", false], ["operations", true, ["see"]]], null);
    expect(saved.areas.filter(item => !item.on).map(item => item.area)).toEqual(["pay", "cash", "invite"]);
    expect([await dbPay(who, "partner"), await can(who, "payroll", "view")]).toEqual([false, false]);
    expect((await readNavigationCapabilities(pool, who.sid, [store])).items[0]?.cash).toBe(false);
    expect(await refused(readBankAccounts(pool, { sessionId: who.sid, locationId: store }))).toBe("cash_access");
    expect(await refused(readCashTransfers(pool, { sessionId: who.sid, from: "2026-01-01", to: "2026-01-31", cancelled: false }))).toBe("cash_access");
    expect([await dbCan(who, "partner", "view"), await dbCan(who, "partner", "create")]).toEqual([true, false]);
    expect((await getLocationAmountLimit(pool, { sessionId: who.sid, locationId: store })).can_edit).toBe(false);
    const pos = (locationId: string) => pool.connect().then(async client => { try { await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_app"); await client.query("SELECT bm.pos_setup_read($1,$2)", [who.sid, locationId]); } finally { await client.query("ROLLBACK"); client.release(); } });
    expect(await refused(pos(store))).toBe("allowed");
    await save(who.id, [["operations", false]], null);
    expect(await refused(pos(store))).toBe("pos_access");
    await save(who.id, [["pay", true], ["cash", true], ["operations", true, ["see", "add", "fix", "cancel", "approve", "download", "setup"]]], null);
    expect([await dbPay(who, "partner"), await dbCan(who, "partner", "approve")]).toEqual([true, true]);
    expect((await inspect.query("SELECT 1 FROM bm.person_access_limits WHERE membership_id=$1", [who.id])).rowCount).toBe(0);
  });

  it("a limited partner cannot get around the limits", async () => {
    const who = await person("partner"), manager = await person("manager");
    await createEnrollmentInvitation(pool, { sessionId: who.sid, email: `early-${randomUUID()}@example.invalid`, role: "manager", expiresInHours: 24, idempotencyKey: randomUUID() });
    await save(who.id, [["cash", false]], null);
    expect((await inspect.query("SELECT 1 FROM bm.user_enrollment_invitations WHERE issued_by_membership_id=$1 AND revoked_at IS NULL", [who.id])).rowCount).toBe(0);
    expect(await refused(createEnrollmentInvitation(pool, { sessionId: who.sid, email: `p-${randomUUID()}@example.invalid`, role: "partner", expiresInHours: 24, idempotencyKey: randomUUID() }))).toBe("limited_partner");
    expect(await refused(person("partner", [], who.userId))).toBe("limited_partner");
    expect(await refused(person("manager", [store], who.userId))).toBe("limited_partner");
    expect(await refused(person("employee", [store], who.userId))).toBe("allowed");
    await save(manager.id, [["cash", false]]);
    expect(await refused(save(manager.id, [["cash", true]], store, who.sid))).toBe("person_access_ceiling");
    expect(await refused(save(who.id, [["cash", true]], null, who.sid))).toBe("person_access_fixed");
  });

  it("only the right people see and change it, with a recent passkey, and never over an unseen change", async () => {
    const employee = await person("employee"), manager = await person("manager"), partner = await person("partner"), second = await person("partner");
    expect((await read(employee.id, store, manager.sid)).can_edit).toBe(true);
    await save(employee.id, [["operations", true, ["see", "add"]]], store, manager.sid);
    expect(await refused(read(employee.id, other, manager.sid))).toBe("person_access");
    expect(await refused(read(manager.id, store, manager.sid))).toBe("person_access");
    expect(await refused(read(employee.id, store, employee.sid))).toBe("person_access");
    expect((await read(second.id, null, partner.sid)).can_edit).toBe(false);
    const ownerId = (await inspect.query<{ id: string }>("SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND role='primary_owner'", [t.tenantId])).rows[0]?.id ?? "";
    expect(await refused(save(ownerId, [["cash", false]], null))).toBe("person_access_fixed");
    const code = await session(t.owner.userId, "email_otp");
    expect(await refused(save(employee.id, [["operations", false]], store, code))).toBe("passkey_step_up");
    const stale = (await read(employee.id)).version;
    await save(employee.id, [["operations", true, ["see"]]]);
    expect(await refused(setPersonAccess(pool, { sessionId: owner, membershipId: employee.id, locationId: store, version: stale, changes: [{ area: "operations", on: false, chosen: [] }] }))).toBe("person_access_changed");
  });

  it("one wrong change saves nothing; a new role starts with its normal access", async () => {
    const who = await person("manager");
    expect(await refused(save(who.id, [["cash", false], ["reports", true, ["add"]]]))).toBe("person_access_invalid");
    expect(area(await read(who.id), "cash").on).toBe(true);
    await save(who.id, [["reports", true, ["see"]]]);
    const row = await inspect.query<{ version: number }>("SELECT version FROM bm.tenant_memberships WHERE id=$1", [who.id]);
    await changeMembership(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, membershipId: who.id, role: "employee", status: "active", expectedVersion: row.rows[0]?.version ?? 0, idempotencyKey: randomUUID() });
    expect((await inspect.query("SELECT 1 FROM bm.person_access_limits WHERE membership_id=$1", [who.id])).rowCount).toBe(0);
    expect(area(await read(who.id), "operations").chosen).toEqual(["see", "add", "fix", "cancel"]);
  });
});
