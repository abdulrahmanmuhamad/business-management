import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addTenantMembership, assignLocation, changeLocationAssignment, changeMembership, createDatabasePool, createEnrollmentInvitation, createLocation, createManagerInvite, databaseErrorConstraint,
  listEnrollmentInvitations, provisionIdentity, readBankAccounts, readCashTransfers, readManagerInvites, readPartnerStores, readPersonAccess, redeemEnrollmentInvitation, resolvePolicyContext,
  msgHome, msgPeople, msgPost, msgPostCreate, msgPosts, msgPrivateOpen, msgRead, msgTeam, msgTeamSend, msgUnread, setPartnerStores, setPersonAccess, type AccessArea, type AccessChoice, type PersonAccess } from "@bm/database";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// Owner, 24 Dec 2026: a partner can have only some of the stores (migration 283).
if (existsSync(".env")) process.loadEnvFile(".env");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

const everyArea: readonly AccessArea[] = ["operations", "schedules", "pay", "cash", "reports", "team", "settings", "invite"];
let t: Awaited<ReturnType<typeof createPosMigrationTenant>>, owner = "", a = "", b = "", c = "", company = "";
interface Person { readonly userId: string; readonly id: string; readonly sid: string }
async function session(userId: string, method: "passkey" | "email_otp" = "passkey", tenant: string | null = t.tenantId): Promise<string> {
  const id = randomUUID();
  await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours',$5,statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant, method]);
  return id;
}
async function person(role: "partner" | "manager" | "employee", stores: readonly string[] = [], name = `Some ${role}`, actor = t.owner.userId): Promise<Person> {
  const userId = await provisionIdentity(pool, { email: `some-${randomUUID()}@example.invalid`, name, emailVerified: true });
  const id = await addTenantMembership(pool, { tenantId: t.tenantId, actorUserId: actor, subjectUserId: userId, role, idempotencyKey: randomUUID() });
  if (role !== "partner") for (const locationId of stores) {
    await assignLocation(pool, { tenantId: t.tenantId, actorUserId: actor, membershipId: id, locationId, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    if (role === "manager") { // The test database starts new managers narrow (tests/support/narrow-managers.mjs).
      await inspect.query("DELETE FROM bm.manager_access_off WHERE membership_id=$1 AND location_id=$2", [id, locationId]);
      await inspect.query("SELECT bm.manager_access_sync($1,$2,true)", [t.tenantId, id]);
    }
  }
  return { userId, id, sid: await session(userId) };
}
const give = async (id: string, stores: readonly string[] | "all", by = owner) => setPartnerStores(pool, { sessionId: by, membershipId: id, allStores: stores === "all",
  locationIds: stores === "all" ? [] : stores, version: (await readPartnerStores(pool, { sessionId: owner, membershipId: id })).version });
async function some(stores: readonly string[], name = "Karim Partner"): Promise<Person> { const who = await person("partner", [], name); await give(who.id, stores); return who; }
const policy = (who: Person) => resolvePolicyContext(pool, who.userId, t.tenantId);
const sees = async (who: Person) => (await policy(who)).locations.map(item => item.locationId).sort();
const read = (id: string, locationId: string | null, by = owner) => readPersonAccess(pool, { sessionId: by, membershipId: id, locationId });
const on = (access: PersonAccess) => access.areas.filter(item => item.on).map(item => item.area);
async function save(id: string, changes: readonly [AccessArea, boolean, (readonly AccessChoice[])?][], locationId: string | null, by = owner) {
  return setPersonAccess(pool, { sessionId: by, membershipId: id, locationId, version: (await read(id, locationId, by)).version, changes: changes.map(([name, value, chosen]) => ({ area: name, on: value, chosen: chosen ?? [] })) });
}
async function refused(work: Promise<unknown>): Promise<string> {
  try { await work; } catch (error) { return databaseErrorConstraint(error) ?? (error as { code?: string }).code ?? (error as Error).message; }
  return "allowed";
}
const version = async (id: string) => (await inspect.query<{ version: number }>("SELECT version FROM bm.tenant_memberships WHERE id=$1", [id])).rows[0]?.version ?? 0;
const change = async (id: string, role: "partner" | "manager" | "employee", status: "active" | "suspended" = "active", actor = t.owner.userId) =>
  changeMembership(pool, { tenantId: t.tenantId, actorUserId: actor, membershipId: id, role, status, expectedVersion: await version(id), idempotencyKey: randomUUID() });
/** Runs one database function the way the app does, and undoes it. */
async function call<T>(sql: string, values: readonly unknown[]): Promise<T> {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_app"); return (await client.query<{ result: T }>(sql, [...values])).rows[0]?.result as T; }
  finally { await client.query("ROLLBACK"); client.release(); }
}
const newStore = (sid: string, name: string, entity = company) => createLocation(pool, { sessionId: sid, legalEntityId: entity, name, type: "gas_station", timezone: "UTC", businessDayCutoff: "00:00",
  currency: "USD", pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" }, idempotencyKey: randomUUID() });

beforeAll(async () => {
  t = await createPosMigrationTenant(pool, `Some ${randomUUID().slice(0, 6)}`);
  [a, b, c] = t.locations; owner = await session(t.owner.userId);
  company = (await inspect.query<{ id: string }>("SELECT id FROM bm.legal_entities WHERE tenant_id=$1", [t.tenantId])).rows[0]?.id ?? "";
});

describe("a partner with only some stores", () => {
  it("has his stores and everything a partner does there, and nothing for the other stores", async () => {
    const who = await person("partner"), same = await person("partner");
    expect(await sees(who)).toEqual([a, b, c].sort());
    expect(await give(who.id, [a, b])).toMatchObject({ role: "partner", all_stores: false });
    expect(await sees(who)).toEqual([a, b].sort());
    expect((await policy(who)).membership).toMatchObject({ role: "manager", storePartner: true });
    expect((await policy(who)).grants.every(grant => grant.locationId === a || grant.locationId === b)).toBe(true);
    for (const store of [a, b]) expect(on(await read(who.id, store))).toEqual(everyArea);
    expect(await refused(read(who.id, c))).toBe("person_access");
    expect(await refused(readBankAccounts(pool, { sessionId: who.sid, locationId: a }))).toBe("allowed");
    expect(await refused(readBankAccounts(pool, { sessionId: who.sid, locationId: c }))).toBe("cash_access");
    // The other partner is untouched.
    expect(await sees(same)).toEqual([a, b, c].sort());
    expect((await policy(same)).membership?.storePartner).toBeUndefined();
  });

  it("keeps what the owner took away, both ways", async () => {
    const who = await person("partner");
    await save(who.id, [["pay", false], ["cash", false], ["reports", true, ["see"]]], null);
    await give(who.id, [a]);
    const at = await read(who.id, a);
    expect(on(at)).toEqual(["operations", "schedules", "reports", "team", "settings", "invite"]);
    expect(at.areas.find(item => item.area === "reports")?.chosen).toEqual(["see"]);
    // A store he gains starts with no more than he has at the others.
    await give(who.id, [a, b]);
    expect(on(await read(who.id, b))).toEqual(on(at));
    await save(who.id, [["pay", true]], b);
    expect([on(await read(who.id, a)).includes("pay"), on(await read(who.id, b)).includes("pay")]).toEqual([false, true]);
    await give(who.id, "all");
    const all = await read(who.id, null);
    expect(all.areas.filter(item => item.available && !item.on).map(item => item.area)).toEqual(["pay", "cash"]);
    expect(all.areas.find(item => item.area === "reports")?.chosen).toEqual(["see"]);
    expect((await policy(who)).grants.some(grant => grant.feature === "payroll")).toBe(false);
    expect(await sees(who)).toEqual([a, b, c].sort());
  });

  it("keeps permissions the owner took from a partner by hand", async () => {
    const who = await person("partner");
    await inspect.query("UPDATE bm.permission_grants SET revoked_at=statement_timestamp() WHERE membership_id=$1 AND feature='payroll'", [who.id]);
    await inspect.query("UPDATE bm.permission_grants SET actions=ARRAY['view'] WHERE membership_id=$1 AND feature='operations'", [who.id]);
    await give(who.id, [a]);
    const at = await read(who.id, a);
    expect(on(at)).toEqual(everyArea.filter(area => area !== "pay"));
    expect(at.areas.find(item => item.area === "operations")?.chosen).toEqual(["see"]);
  });

  it("stores can be swapped the same day; his switches stay where he stays, and people he added keep their access", async () => {
    const who = await some([a, b]);
    const added = await person("employee", [b], "Added Employee", t.owner.userId);
    const mine = await provisionIdentity(pool, { email: `mine-${randomUUID()}@example.invalid`, name: "Mine", emailVerified: true });
    const mineId = await addTenantMembership(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, subjectUserId: mine, role: "employee", idempotencyKey: randomUUID() });
    await assignLocation(pool, { tenantId: t.tenantId, actorUserId: who.userId, membershipId: mineId, locationId: b, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    await save(who.id, [["cash", false]], a);
    await give(who.id, [a, c]);
    expect(await sees(who)).toEqual([a, c].sort());
    expect(on(await read(who.id, a))).not.toContain("cash");
    expect((await policy(who)).grants.some(grant => grant.locationId === b)).toBe(false);
    for (const id of [added.userId, mine]) expect((await resolvePolicyContext(pool, id, t.tenantId)).grants.filter(grant => grant.feature === "operations" && grant.locationId === b)).toHaveLength(1);
    await give(who.id, [a, b]);
    expect(await sees(who)).toEqual([a, b].sort());
  });

  it("is only the owner's to change, with a recent passkey, never over an unseen change", async () => {
    const who = await some([a]), all = await person("partner"), manager = await person("manager", [a]), other = await some([a]);
    for (const by of [all, manager, other, who]) {
      expect(await refused(give(who.id, [a, b], by.sid))).toBe("store_partner_owner_only");
      expect(await refused(change(who.id, "employee", "active", by.userId))).not.toBe("allowed");
      expect(await refused(change(who.id, "partner", "suspended", by.userId))).not.toBe("allowed");
    }
    const row = (await inspect.query<{ id: string; version: number }>("SELECT id,version FROM bm.employee_location_assignments WHERE employee_membership_id=$1 AND status='active'", [who.id])).rows[0];
    for (const by of [all, manager, other]) expect(await refused(changeLocationAssignment(pool, { tenantId: t.tenantId, actorUserId: by.userId, assignmentId: row?.id ?? "", role: "manager", status: "inactive",
      activeFrom: "2020-01-01", expectedVersion: row?.version ?? 0, idempotencyKey: randomUUID() }))).toBe("store_partner_owner_only");
    expect(await refused(assignLocation(pool, { tenantId: t.tenantId, actorUserId: all.userId, membershipId: who.id, locationId: b, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID() }))).toBe("store_partner_owner_only");
    for (const by of [all, other, who]) { expect((await read(who.id, a, by.sid)).can_edit).toBe(false); expect(await refused(save(who.id, [["cash", false]], a, by.sid))).toBe("person_access_fixed"); }
    for (const by of [all, other, who]) expect(await refused(call("SELECT bm.manager_access_set($1,$2,$3,'pay',false) AS result", [by.sid, a, who.id]))).toBe("store_partner_owner_only");
    expect(await sees(who)).toEqual([a]);
    const code = await session(t.owner.userId, "email_otp"), seen = await readPartnerStores(pool, { sessionId: owner, membershipId: who.id });
    expect(await refused(give(who.id, [b], code))).toBe("passkey_step_up");
    await give(who.id, [a, b]);
    expect(await refused(setPartnerStores(pool, { sessionId: owner, membershipId: who.id, allStores: true, locationIds: [], version: seen.version }))).toBe("person_access_changed");
    expect(await refused(give(who.id, []))).toBe("partner_stores_none");
    expect(await refused(give(who.id, [randomUUID()]))).toBe("partner_store_missing");
    const ownerId = (await inspect.query<{ id: string }>("SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND role='primary_owner'", [t.tenantId])).rows[0]?.id ?? "";
    expect(await refused(give(ownerId, [a]))).toBe("person_access_fixed");
  });

  it("suspended and brought back, he has no store until the owner chooses again; a manager or employee can become one", async () => {
    const who = await some([a]);
    await change(who.id, "partner", "suspended"); await change(who.id, "partner", "active");
    expect((await policy(who)).membership).toMatchObject({ role: "manager", storePartner: true });
    expect(await sees(who)).toEqual([]);
    await give(who.id, [b]); expect(await sees(who)).toEqual([b]); expect(on(await read(who.id, b))).toEqual(everyArea);
    await change(who.id, "manager");
    expect((await policy(who)).membership?.storePartner).toBeUndefined();
    expect(await sees(who)).toEqual([b]);
    const employee = await person("employee", [a, b]);
    await give(employee.id, [b, c]);
    expect(await sees(employee)).toEqual([b, c].sort());
    expect((await policy(employee)).membership).toMatchObject({ role: "manager", storePartner: true });
    expect(on(await read(employee.id, b))).toEqual(everyArea);
  });

  it("an invitation carries the stores, and they are ready at the first sign-in", async () => {
    const email = `invited-${randomUUID()}@example.invalid`, idempotencyKey = randomUUID();
    const ask = { sessionId: owner, email, role: "partner" as const, expiresInHours: 24, idempotencyKey };
    const made = await createEnrollmentInvitation(pool, { ...ask, locationIds: [b, a] });
    expect((await createEnrollmentInvitation(pool, { ...ask, locationIds: [a, b] })).id).toBe(made.id);
    expect(await refused(createEnrollmentInvitation(pool, { ...ask, locationIds: [a, c] }))).toBe("user_enrollment_idempotency_conflict");
    expect((await listEnrollmentInvitations(pool, owner)).find(item => item.id === made.id)).toMatchObject({ intended_role: "partner", some_stores: true, state: "pending", location: expect.stringMatching(/location A, .*location B$/u) });
    const userId = (await inspect.query<{ id: string }>("UPDATE bm_auth.users SET email_verified=true WHERE email=$1 RETURNING id", [email])).rows[0]?.id ?? "";
    const result = await redeemEnrollmentInvitation(pool, await session(userId, "passkey", null), made.secret, randomUUID());
    expect(result).toMatchObject({ state: "redeemed" });
    const who = { userId, id: String(result.membership_id), sid: "" };
    expect(await sees(who)).toEqual([a, b].sort());
    expect(on(await read(who.id, a))).toEqual(everyArea);
    const all = await person("partner");
    expect(await refused(createEnrollmentInvitation(pool, { sessionId: all.sid, email: `x-${randomUUID()}@example.invalid`, role: "partner", expiresInHours: 24, idempotencyKey: randomUUID(), locationIds: [a] }))).toBe("store_partner_owner_only");
  });

  it("can open a store: it becomes his, and the owner and the partners with every store see it at once", async () => {
    const who = await some([a]), all = await person("partner"), beside = await some([a, b]), manager = await person("manager", [a]);
    await save(who.id, [["pay", false]], a);
    const made = await newStore(who.sid, `Opened ${randomUUID().slice(0, 6)}`);
    expect(await sees(who)).toEqual([a, made.id].sort());
    expect((await resolvePolicyContext(pool, t.owner.userId, t.tenantId)).locations.map(item => item.locationId)).toContain(made.id);
    expect(await sees(all)).toContain(made.id);
    expect(await sees(beside)).toEqual([a, b].sort());
    expect(await sees(manager)).toEqual([a]);
    // It starts with what he has at his other stores: not with Pay, which the owner took away.
    expect(on(await read(who.id, made.id))).toEqual(everyArea.filter(area => area !== "pay"));
    expect((await inspect.query("SELECT 1 FROM bm.audit_events WHERE action='location.created' AND record_id=$1 AND actor_id=$2", [made.id, who.userId])).rowCount).toBe(1);
    await save(who.id, [["pay", true]], a);
    expect(on(await read(who.id, a))).toContain("pay");
    // A company he has no store in is not his to use or to see.
    const hidden = randomUUID();
    await inspect.query("INSERT INTO bm.legal_entities (tenant_id,id,name) VALUES ($1,$2,'Hidden company')", [t.tenantId, hidden]);
    expect(await refused(newStore(who.sid, "Wrong company", hidden))).toBe("BM404");
    expect(JSON.stringify(await call("SELECT bm.list_legal_entities_v1($1) AS result", [who.sid]))).not.toContain("Hidden company");
    for (const by of [manager, await person("employee", [a])]) expect(await refused(newStore(by.sid, "Not allowed"))).toBe("BM403");
  });

  it("invites and manages the managers and employees of his stores, never past his own access", async () => {
    const who = await some([a, b]), manager = await person("manager", [a]), far = await person("manager", [c]);
    expect((await readManagerInvites(pool, who.sid)).stores.map(item => item.location_id).sort()).toEqual([a, b].sort());
    const ask = (locationId: string, role: "manager" | "employee" = "manager") => createManagerInvite(pool, { sessionId: who.sid, email: `team-${randomUUID()}@example.invalid`, role, locationId, expiresInHours: 24, idempotencyKey: randomUUID() });
    expect(await refused(ask(a))).toBe("allowed"); expect(await refused(ask(c))).toBe("manager_invite");
    expect(await refused(createEnrollmentInvitation(pool, { sessionId: who.sid, email: `p-${randomUUID()}@example.invalid`, role: "partner", expiresInHours: 24, idempotencyKey: randomUUID() }))).toBe("BM403");
    expect((await read(manager.id, a, who.sid)).can_edit).toBe(true);
    expect(on(await save(manager.id, [["cash", false]], a, who.sid))).not.toContain("cash");
    expect(await refused(read(far.id, c, who.sid))).toBe("person_access");
    await save(who.id, [["pay", false]], a);
    await save(manager.id, [["pay", false]], a);
    expect(await refused(save(manager.id, [["pay", true]], a, who.sid))).toBe("person_access_ceiling");
    expect(await refused(call("SELECT bm.manager_access_set($1,$2,$3,'pay',true) AS result", [who.sid, a, manager.id]))).toBe("person_access_ceiling");
    expect(await refused(ask(a))).toBe("limited_partner"); expect(await refused(ask(a, "employee"))).toBe("allowed");
    await save(who.id, [["pay", true]], a);
    expect(await refused(change(manager.id, "employee", "active", who.userId))).toBe("allowed");
    expect(await refused(change(manager.id, "partner", "active", who.userId))).not.toBe("allowed");
  });

  it("sees a transfer with a store that isn't his as Another store, and can't make or undo one", async () => {
    const who = await some([a, b]), manager = await person("manager", [a]), banks = new Map<string, string>();
    for (const store of [a, b, c]) {
      const id = randomUUID(); banks.set(store, id);
      await inspect.query(`INSERT INTO bm.bank_accounts (tenant_id,id,location_id,bank_name,account_type,account_number,created_by) VALUES ($1,$2,$3,$4,'checking',$5,$6)`,
        [t.tenantId, id, store, store === c ? "Secret Bank" : "Our Bank", String(Math.floor(1e9 * Math.random())).padStart(9, "1"), t.owner.userId]);
    }
    const move = (sid: string, from: string, to: string) => pool.connect().then(async client => { try {
      await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_app"); const id = randomUUID();
      await client.query("SELECT bm.cash_transfer($1,$2,NULL,'bank',$3,NULL,'bank',$4,$5,current_date,NULL,NULL)", [sid, id, banks.get(from), banks.get(to), 5000]); await client.query("COMMIT"); return id;
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); } });
    const cross = await move(owner, c, a), own = await move(who.sid, a, b), away = randomUUID();
    expect(await refused(move(who.sid, a, c))).toBe("cash_access"); expect(away).toBeTruthy();
    const span = { from: new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10), to: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10), cancelled: true };
    const seen = await readCashTransfers(pool, { sessionId: who.sid, ...span }), row = seen.transfers.find(item => item.id === cross);
    expect(row).toMatchObject({ cents: 5000, other_store: true, from: { location_id: null, location: "Another store", type_name: "Another store", bank_id: null }, to: { location_id: a } });
    expect(seen.transfers.find(item => item.id === own)).not.toHaveProperty("other_store");
    expect(JSON.stringify(seen)).not.toMatch(/Secret Bank|location C/u);
    expect(await refused(call("SELECT bm.cash_undo($1,$2,'wrong') AS result", [who.sid, cross]))).toBe("cash_owner");
    expect(JSON.stringify((await readCashTransfers(pool, { sessionId: owner, ...span })).transfers.find(item => item.id === cross))).toContain("Secret Bank");
    // An ordinary manager still doesn't see it at all.
    expect((await readCashTransfers(pool, { sessionId: manager.sid, ...span })).transfers.some(item => item.id === cross)).toBe(false);
  });

  it("advances: he sees and decides the ones at his stores only", async () => {
    const who = await some([a]), ids: Record<string, string> = {}, manager = await person("manager", [a]);
    for (const store of [a, c]) {
      const worker = await person("employee", [store], `Worker ${store === a ? "near" : "far"}`), rel = (await inspect.query<{ id: string }>("SELECT id FROM bm.employee_location_assignments WHERE employee_membership_id=$1", [worker.id])).rows[0]?.id;
      const made = await pool.connect().then(async client => { try { await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_app");
        const result = await client.query<{ r: { id: string } }>("SELECT bm.request_own_advance($1,$2,$3,$4,current_date,$5,$6) AS r", [worker.sid, rel, 2500, "USD", "Need it", randomUUID()]); await client.query("COMMIT"); return result.rows[0]?.r.id ?? ""; } finally { client.release(); } });
      ids[store] = made;
    }
    const list = JSON.stringify(await call("SELECT bm.pay_advances($1) AS result", [who.sid]));
    expect(list).toContain(ids[a]); expect(list).not.toContain(ids[c]);
    expect(await refused(call("SELECT bm.pay_advances($1) AS result", [manager.sid]))).toBe("BM404");
    const decide = (id: string) => refused(call("SELECT bm.pay_advance_decide($1,$2,true,$3,NULL::integer) AS result", [who.sid, id, randomUUID()]));
    expect(await decide(ids[c] ?? "")).toBe("BM404"); expect(await decide(ids[a] ?? "")).toBe("allowed");
    await save(who.id, [["pay", false]], a);
    expect(await decide(ids[a] ?? "")).toBe("BM404");
    expect(JSON.stringify(await call("SELECT bm.pay_advances($1) AS result", [who.sid]))).not.toContain(ids[a]);
  });

  it("does the owner-and-partner jobs of a store at his stores only", async () => {
    const who = await some([a]), manager = await person("manager", [a]);
    const auto = (sid: string, store: string) => refused(call("SELECT bm.set_pnc_auto_post($1,$2,true,0) AS result", [sid, store]));
    expect([await auto(who.sid, a), await auto(who.sid, c), await auto(manager.sid, a)]).toEqual(["allowed", "42501", "42501"]);
    const outside = (sid: string, store: string) => refused(call("SELECT bm.list_shifts_outside_calendar($1,$2) AS result", [sid, store]));
    expect([await outside(who.sid, a), await outside(who.sid, c), await outside(manager.sid, a)]).toEqual(["allowed", "42501", "42501"]);
    const start = (sid: string, store: string) => refused(call("SELECT bm.fuel_ledger_change_start($1,$2,'[]'::jsonb) AS result", [sid, store]));
    expect(await start(manager.sid, a)).toBe("fuel_ledger_start_owner"); expect(await start(who.sid, a)).not.toBe("fuel_ledger_start_owner"); expect(await start(who.sid, c)).not.toBe("allowed");
    const at = async (role: string, id: string, store: string | null) => (await inspect.query<{ l: boolean }>("SELECT bm.store_partner_at($1,$2,$3,$4) AS l", [t.tenantId, id, store, role])).rows[0]?.l;
    expect([await at("operations", who.id, a), await at("operations", who.id, c), await at("operations", who.id, null), await at("operations", manager.id, a)]).toEqual([true, false, false, false]);
    await save(who.id, [["operations", false]], a);
    expect(await at("operations", who.id, a)).toBe(false); expect(await auto(who.sid, a)).toBe("42501");
  });

  it("messages: a partner at his stores, and nothing of the others", async () => {
    const who = await some([a, b], "Messages Partner"), near = await person("employee", [a]), far = await person("employee", [c]), boss = await person("manager", [c]);
    expect(await msgHome(pool, { sessionId: who.sid, locationId: a })).toMatchObject({ can_pin: true, can_urgent: true, me: { user_id: who.userId, role: "partner" } });
    expect((await msgPeople(pool, { sessionId: near.sid, locationId: a })).items.find(item => item.user_id === who.userId)).toMatchObject({ role: "partner" });
    const said = randomUUID(), posted = randomUUID(), before = await msgUnread(pool, { sessionId: who.sid });
    await msgTeamSend(pool, { sessionId: far.sid, id: said, locationId: c, body: "Far words" }); await msgPostCreate(pool, { sessionId: boss.sid, id: posted, locationId: c, title: "Far news", body: "Only there", pinned: false, urgent: true });
    expect(await msgUnread(pool, { sessionId: who.sid })).toEqual(before);
    for (const work of [() => msgHome(pool, { sessionId: who.sid, locationId: c }), () => msgPeople(pool, { sessionId: who.sid, locationId: c }), () => msgTeam(pool, { sessionId: who.sid, locationId: c }),
      () => msgPosts(pool, { sessionId: who.sid, locationId: c }), () => msgTeamSend(pool, { sessionId: who.sid, id: randomUUID(), locationId: c, body: "x" })]) expect(await refused(work())).toBe("msg_access");
    expect(await refused(msgPost(pool, { sessionId: who.sid, id: posted }))).toBe("msg_missing");
    expect(await refused(msgPrivateOpen(pool, { sessionId: who.sid, userId: far.userId }))).toBe("msg_person");
    await msgRead(pool, { sessionId: who.sid, ids: [said, posted] });
    expect((await inspect.query("SELECT 1 FROM bm.msg_reads WHERE user_id=$1 AND message_id=ANY($2)", [who.userId, [said, posted]])).rowCount).toBe(0);
    expect((await inspect.query("SELECT 1 FROM bm.notification_inbox WHERE recipient_id=$1 AND location_id=$2", [who.id, c])).rowCount).toBe(0);
    // A store he loses is gone at once, with what was unread there; one he gains opens.
    await msgTeamSend(pool, { sessionId: near.sid, id: randomUUID(), locationId: a, body: "Near words" });
    expect((await msgUnread(pool, { sessionId: who.sid })).unread).toBe(before.unread + 1);
    await give(who.id, [b, c]);
    expect((await msgUnread(pool, { sessionId: who.sid })).unread).toBe(before.unread);
    expect(await refused(msgTeam(pool, { sessionId: who.sid, locationId: a }))).toBe("msg_access");
    expect((await msgTeam(pool, { sessionId: who.sid, locationId: c })).items.map(item => item.id)).toContain(said);
  });

  it("no read in the whole app gives him another store's name, id or people", async () => {
    const secret = `Hidden ${randomUUID().slice(0, 8)}`, place = await newStore(owner, `${secret} store`);
    const far = await person("employee", [place.id], `${secret} worker`), shared = await person("employee", [a, place.id], "Shared worker"), boss = await person("manager", [place.id], `${secret} boss`);
    const who = await some([a, b]);
    await msgTeamSend(pool, { sessionId: far.sid, id: randomUUID(), locationId: place.id, body: `${secret} words` });
    await msgPostCreate(pool, { sessionId: boss.sid, id: randomUUID(), locationId: place.id, title: `${secret} news`, body: secret, pinned: true, urgent: true });
    const functions = (await inspect.query<{ name: string; names: string[]; types: string[]; ret: string; retset: boolean }>(`SELECT p.oid::regproc::text AS name, p.proargnames[1:p.pronargs] AS names,
        ARRAY(SELECT format_type(x, NULL) FROM unnest(p.proargtypes) x) AS types, format_type(p.prorettype, NULL) AS ret, p.proretset AS retset
      FROM pg_proc p WHERE p.pronamespace='bm'::regnamespace AND has_function_privilege('bm_app', p.oid, 'EXECUTE') AND p.pronargs > 0 AND p.proargnames IS NOT NULL
        AND p.proargnames[1] ~ '(session|^sid$)' AND format_type(p.proargtypes[0], NULL) = 'uuid'`)).rows;
    const today = new Date().toISOString().slice(0, 10), monthStart = `${today.slice(0, 8)}01`;
    let answered = 0; const leaks: string[] = [], client = await pool.connect();
    try {
      for (const fn of functions) for (const store of [place.id, a, null]) for (const about of [far.id, shared.id, boss.id]) {
        if (about !== far.id && !fn.names.some(name => /member|person|employee/u.test(name))) continue;
        const values = fn.types.map((type, index) => {
          const name = fn.names[index] ?? "";
          if (index === 0) return who.sid;
          if (type === "uuid") return /loc|store|place/u.test(name) && !/employee/u.test(name) ? store : /member|person/u.test(name) ? about : null;
          if (type === "uuid[]") return [store ?? a];
          if (type === "date") return /to|through|end|until/u.test(name) ? today : monthStart;
          if (type === "integer") return 50;
          if (type === "boolean") return false;
          if (type === "text") return /kind/u.test(name) ? "assignment" : /collection/u.test(name) ? "assignments" : "";
          return null;
        });
        await client.query("BEGIN");
        try {
          await client.query("SET LOCAL ROLE bm_app"); await client.query("SET LOCAL statement_timeout='5s'");
          const rows = (await client.query(`SELECT to_jsonb(x) AS r FROM ${fn.name}(${fn.types.map((type, index) => `$${index + 1}::${type}`).join(",")}) x`, values)).rows;
          const text = JSON.stringify(rows);
          if (rows.length > 0 && text !== '[{"r":null}]') answered++;
          // An answer that only repeats the id he asked with tells him nothing.
          if (text.includes(secret) || (store !== place.id && text.includes(place.id))) leaks.push(`${fn.name}(${store === null ? "none" : store === a ? "own" : "other"}): ${text.slice(Math.max(0, text.indexOf(text.includes(secret) ? secret : place.id) - 120), text.indexOf(text.includes(secret) ? secret : place.id) + 60)}`);
        } catch { /* refused */ } finally { await client.query("ROLLBACK"); }
      }
    } finally { client.release(); }
    expect(leaks).toEqual([]);
    expect(answered).toBeGreaterThan(60);
  }, 240_000);
});
