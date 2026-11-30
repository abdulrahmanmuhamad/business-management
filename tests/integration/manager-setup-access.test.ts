import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, enrollmentEmailEligible, enrollmentInvitationStatus, enrollmentTokenAllowsEmail, createDatabasePool, createLocation, createManagerInvite, createTenantFoundation, getLocationShiftAccess,
  listEnrollmentInvitations, provisionIdentity, provisionTenantPrimaryOwner, readCash, readManagerInvites, readPncSetup, readSetupChanges,
  redeemEnrollmentInvitation, revokeManagerInvite, savePncSetup, setEntryPhotoRule, setLocationAmountLimit, setLocationShiftAccess, setManagerAccess
} from "@bm/database";

// Owner, 18 Nov 2026: managers set up their stores like the owner; each setup box shows who changed it last;
// managers invite people to their stores once the owner turns "Invite people" on (migration 157).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Tests require isolated test database URLs.");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), legalEntity = randomUUID(), locA = randomUUID();
let locB = "", ownerUser = "", owner = "", manager = "", managerMember = "", worker = "";
const refused = (constraint: string) => expect.objectContaining({ constraint });
// The invitation already created the pending account; the person verifies the email and signs in.
async function accept(email: string, name: string): Promise<string> {
  const row = (await inspect.query<{ id: string }>("UPDATE bm_auth.users SET name=$2, email_verified=true WHERE email=$1 RETURNING id", [email, name])).rows[0];
  if (row === undefined) throw new Error("invited account missing");
  return session(row.id);
}

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function member(name: string, role: "manager" | "employee") {
  const user = await provisionIdentity(pool, { email: `ms-${name.toLowerCase()}-${randomUUID()}@example.test`, name, emailVerified: true });
  const id = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: id, locationId: locA, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { session: await session(user), membership: id };
}
const shiftAccess = async (sessionId: string, location: string) => {
  const current = await getLocationShiftAccess(pool, { sessionId: owner, locationId: location }) as { version: number };
  return setLocationShiftAccess(pool, { sessionId, locationId: location, shiftOnly: true, graceMinutes: 30, expectedVersion: current.version });
};

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: locA, tenantName: "Synthetic setup", legalEntityName: "Synthetic entity",
    locationName: "Setup station A [full managers]", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `ms-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  locB = (await createLocation(pool, { sessionId: owner, legalEntityId: legalEntity, name: "Setup station B [full managers]", type: "gas_station", timezone: "UTC",
    businessDayCutoff: "00:00", currency: "USD", pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" }, idempotencyKey: randomUUID() })).id;
  const m = await member("Mohamed", "manager"); manager = m.session; managerMember = m.membership;
  worker = (await member("Wendy", "employee")).session;
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("a manager sets up their store like the owner", () => {
  it("changes the entry rules at their store, not at another store, and not with Daily operations off", async () => {
    expect((await getLocationShiftAccess(pool, { sessionId: manager, locationId: locA }) as { can_edit: boolean }).can_edit).toBe(true);
    await expect(shiftAccess(manager, locA)).resolves.toMatchObject({ shift_only: true, grace_minutes: 30 });
    await expect(setLocationAmountLimit(pool, { sessionId: manager, locationId: locA, minorUnits: "150000", expectedVersion: 0 })).resolves.toBeTruthy();
    await expect(setEntryPhotoRule(pool, { sessionId: manager, locationId: locA, required: true, expectedVersion: 0 })).resolves.toBeTruthy();
    await expect(shiftAccess(manager, locB)).rejects.toMatchObject({ code: "42501" });
    await expect(shiftAccess(worker, locA)).rejects.toMatchObject({ code: "42501" });
    await setManagerAccess(pool, { sessionId: owner, locationId: locA, membershipId: managerMember, area: "operations", on: false });
    await expect(shiftAccess(manager, locA)).rejects.toMatchObject({ code: "42501" });
    await setManagerAccess(pool, { sessionId: owner, locationId: locA, membershipId: managerMember, area: "operations", on: true });
  });

  it("edits the PNC safe setup and may set the cash starting balance", async () => {
    expect((await readPncSetup(pool, { sessionId: manager, locationId: locA })).owner).toBe(true);
    await expect(savePncSetup(pool, { sessionId: manager, locationId: locA, expectedVersion: 0, siteName: "KPTR5", safeSerial: "UG27798", cashiers: [] }))
      .resolves.toEqual({ status: "saved" });
    expect((await readCash(pool, { sessionId: manager, locationId: locA })).manage).toBe(true);
    expect((await readCash(pool, { sessionId: owner, locationId: locA })).manage).toBe(true);
  });

  it("shows who changed each setup box last, to owners and the store's managers only", async () => {
    const seen = await readSetupChanges(pool, { sessionId: owner, locationId: locA });
    expect(seen.mine).toBe("primary_owner");
    expect(seen.changes.entry_rules).toMatchObject({ by: "Mohamed", role: "manager" });
    expect(seen.changes.pnc_setup).toMatchObject({ by: "Mohamed", role: "manager" });
    await shiftAccess(owner, locA);
    expect((await readSetupChanges(pool, { sessionId: manager, locationId: locA })).changes.entry_rules).toMatchObject({ by: "Olivia Owner", role: "primary_owner" });
    await expect(readSetupChanges(pool, { sessionId: manager, locationId: locB })).rejects.toEqual(refused("setup_changes"));
    await expect(readSetupChanges(pool, { sessionId: worker, locationId: locA })).rejects.toEqual(refused("setup_changes"));
  });
});

describe("a manager invites people to their store once the owner turns it on", () => {
  const invite = (email: string, role: "employee" | "manager", location = locA) =>
    createManagerInvite(pool, { sessionId: manager, email, role, locationId: location, expiresInHours: 24, idempotencyKey: randomUUID() });

  it("is off until the owner turns it on, then the new person starts at that store", async () => {
    expect((await readManagerInvites(pool, manager)).stores).toEqual([]);
    await expect(invite(`ms-new-${randomUUID()}@example.test`, "employee")).rejects.toEqual(refused("manager_invite"));
    await setManagerAccess(pool, { sessionId: owner, locationId: locA, membershipId: managerMember, area: "invite", on: true });
    expect((await readManagerInvites(pool, manager)).stores.map((store) => store.location_id)).toEqual([locA]);
    await expect(invite(`ms-new-${randomUUID()}@example.test`, "employee", locB)).rejects.toEqual(refused("manager_invite"));
    await expect(createManagerInvite(pool, { sessionId: manager, email: "x@example.test", role: "partner" as "employee", locationId: locA, expiresInHours: 24, idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ code: "BM422" });

    const email = `ms-sam-${randomUUID()}@example.test`;
    const created = await invite(email, "employee");
    const sam = await accept(email, "Sam");
    const redeemed = await redeemEnrollmentInvitation(pool, sam, created.secret, randomUUID());
    expect(redeemed).toMatchObject({ state: "redeemed" });
    const placed = await inspect.query<{ location_id: string; location_role: string; status: string }>(
      "SELECT location_id, location_role, status FROM bm.employee_location_assignments WHERE employee_membership_id=$1", [redeemed.membership_id]);
    expect(placed.rows).toEqual([{ location_id: locA, location_role: "employee", status: "active" }]);
    const access = await inspect.query<{ feature: string }>("SELECT feature FROM bm.permission_grants WHERE membership_id=$1 AND revoked_at IS NULL ORDER BY feature", [redeemed.membership_id]);
    expect(access.rows.map((row) => row.feature)).toEqual(["about", "operations", "schedules"]);

    const ownerList = await listEnrollmentInvitations(pool, owner);
    expect(ownerList.find((item) => item.id === created.id)).toMatchObject({ invited_by: "Mohamed", invited_by_role: "manager", location: "Setup station A [full managers]", state: "redeemed" });
  });

  it("a manager invite becomes a manager at the store; the manager can revoke a pending invite; off again stops new ones", async () => {
    const email = `ms-mia-${randomUUID()}@example.test`;
    const created = await invite(email, "manager");
    const redeemed = await redeemEnrollmentInvitation(pool, await accept(email, "Mia"), created.secret, randomUUID());
    const role = await inspect.query<{ role: string; location_role: string }>(`SELECT m.role, a.location_role FROM bm.tenant_memberships m
      JOIN bm.employee_location_assignments a ON a.employee_membership_id = m.id WHERE m.id=$1`, [redeemed.membership_id]);
    expect(role.rows).toEqual([{ role: "manager", location_role: "manager" }]);

    const pending = await invite(`ms-later-${randomUUID()}@example.test`, "employee");
    const after = await revokeManagerInvite(pool, { sessionId: manager, id: pending.id, version: 1 });
    expect(after.items.find((item) => item.id === pending.id)?.state).toBe("revoked");

    await setManagerAccess(pool, { sessionId: owner, locationId: locA, membershipId: managerMember, area: "invite", on: false });
    await expect(invite(`ms-no-${randomUUID()}@example.test`, "employee")).rejects.toEqual(refused("manager_invite"));
    await expect(readManagerInvites(pool, owner)).rejects.toEqual(refused("manager_invite"));
  });
});

// Post-#190 audit SEC-02 (migration 188).
describe("delegated invitations and the store's date", () => {
  it("an invitation a manager sent stops working when the manager may no longer invite there, and works again when allowed", async () => {
    await setManagerAccess(pool, { sessionId: owner, locationId: locA, membershipId: managerMember, area: "invite", on: true });
    const email = `ms-paused-${randomUUID()}@example.test`;
    const created = await createManagerInvite(pool, { sessionId: manager, email, role: "employee", locationId: locA, expiresInHours: 24, idempotencyKey: randomUUID() });
    await setManagerAccess(pool, { sessionId: owner, locationId: locA, membershipId: managerMember, area: "invite", on: false });
    // Both lists say it no longer works, instead of "pending" (migration 206).
    const ownerList = await listEnrollmentInvitations(pool, owner);
    expect(ownerList.find((item) => item.id === created.id)?.state).toBe("invalid");
    await setManagerAccess(pool, { sessionId: owner, locationId: locA, membershipId: managerMember, area: "invite", on: true });
    expect((await readManagerInvites(pool, manager)).items.find((item) => item.id === created.id)?.state).toBe("pending");
    await setManagerAccess(pool, { sessionId: owner, locationId: locA, membershipId: managerMember, area: "invite", on: false });
    const person = await accept(email, "Pat");
    expect(await redeemEnrollmentInvitation(pool, person, created.secret, randomUUID())).toEqual({ state: "unavailable" });
    await setManagerAccess(pool, { sessionId: owner, locationId: locA, membershipId: managerMember, area: "invite", on: true });
    expect(await redeemEnrollmentInvitation(pool, person, created.secret, randomUUID())).toMatchObject({ state: "redeemed" });

    // The manager's record at the store ends: their open invitations stop too.
    const later = `ms-ended-${randomUUID()}@example.test`;
    const pending = await createManagerInvite(pool, { sessionId: manager, email: later, role: "employee", locationId: locA, expiresInHours: 24, idempotencyKey: randomUUID() });
    await inspect.query("UPDATE bm.employee_location_assignments SET active_until = '2020-12-31' WHERE tenant_id=$1 AND employee_membership_id=$2 AND location_id=$3",
      [tenant, managerMember, locA]);
    expect(await redeemEnrollmentInvitation(pool, await accept(later, "Lee"), pending.secret, randomUUID())).toEqual({ state: "unavailable" });
    await inspect.query("UPDATE bm.employee_location_assignments SET active_until = NULL WHERE tenant_id=$1 AND employee_membership_id=$2 AND location_id=$3",
      [tenant, managerMember, locA]);
  });

  // Post-#240 audit CP26, CP27 (migration 224): the public status and the sign-in code for the link follow the same check
  // as the lists and redemption, and that check also needs the sender's own account to be active.
  it("a link whose sender may no longer invite reads as unavailable and gets no sign-in code, including when the sender's account is suspended", async () => {
    await setManagerAccess(pool, { sessionId: owner, locationId: locA, membershipId: managerMember, area: "invite", on: true });
    const email = `ms-link-${randomUUID()}@example.test`;
    const created = await createManagerInvite(pool, { sessionId: manager, email, role: "employee", locationId: locA, expiresInHours: 24, idempotencyKey: randomUUID() });
    const works = async () => ({
      status: (await enrollmentInvitationStatus(pool, created.secret)) as { state?: string; recipient_label?: string },
      token: await enrollmentTokenAllowsEmail(pool, created.secret, email),
      code: await enrollmentEmailEligible(pool, email, { invitationSecret: created.secret }),
      listed: (await listEnrollmentInvitations(pool, owner)).find((item) => item.id === created.id)?.state
    });
    expect(await works()).toMatchObject({ status: { state: "pending" }, token: true, code: true, listed: "pending" });
    // CP26: the manager may no longer invite there.
    await setManagerAccess(pool, { sessionId: owner, locationId: locA, membershipId: managerMember, area: "invite", on: false });
    const off = await works();
    expect(off).toMatchObject({ status: { state: "unavailable" }, token: false, code: false, listed: "invalid" });
    expect(off.status).toEqual({ available: false, state: "unavailable" });
    await setManagerAccess(pool, { sessionId: owner, locationId: locA, membershipId: managerMember, area: "invite", on: true });
    expect(await works()).toMatchObject({ status: { state: "pending" }, token: true, code: true, listed: "pending" });
    // CP27: the manager's own account is suspended while the membership stays active.
    const managerUser = (await inspect.query<{ user_id: string }>("SELECT user_id FROM bm.tenant_memberships WHERE id = $1", [managerMember])).rows[0]?.user_id;
    await inspect.query("UPDATE bm_auth.users SET status = 'suspended' WHERE id = $1", [managerUser]);
    try {
      expect(await works()).toMatchObject({ status: { state: "unavailable" }, token: false, code: false, listed: "invalid" });
      expect(await redeemEnrollmentInvitation(pool, await accept(email, "Sam"), created.secret, randomUUID())).toEqual({ state: "unavailable" });
    } finally { await inspect.query("UPDATE bm_auth.users SET status = 'active' WHERE id = $1", [managerUser]); }
    expect(await works()).toMatchObject({ status: { state: "pending" }, token: true, listed: "pending" });
  });

  it("a manager's record starts and ends by the store's own date, not the server's", async () => {
    // A store far ahead of UTC: its date is the next day for most of the UTC day.
    await inspect.query("UPDATE bm.locations SET timezone = 'Pacific/Kiritimati' WHERE tenant_id=$1 AND id=$2", [tenant, locA]);
    try {
      const day = (await inspect.query<{ d: string }>("SELECT to_char((statement_timestamp() AT TIME ZONE 'Pacific/Kiritimati')::date, 'YYYY-MM-DD') AS d")).rows[0]?.d ?? "";
      const runs = async () => (await inspect.query<{ ok: boolean }>("SELECT bm.manager_runs_store($1,$2,$3,'team') AS ok", [tenant, managerMember, locA])).rows[0]?.ok;
      const set = (from: string, until: string | null) => inspect.query(
        "UPDATE bm.employee_location_assignments SET active_from=$4::date, active_until=$5::date WHERE tenant_id=$1 AND employee_membership_id=$2 AND location_id=$3",
        [tenant, managerMember, locA, from, until]);
      await set(day, null);
      expect(await runs()).toBe(true);
      await set("2020-01-01", day);
      expect(await runs()).toBe(true);
      const yesterday = (await inspect.query<{ d: string }>("SELECT to_char($1::date - 1, 'YYYY-MM-DD') AS d", [day])).rows[0]?.d ?? "";
      await set("2020-01-01", yesterday);
      expect(await runs()).toBe(false);
      await set("2020-01-01", null);
    } finally {
      await inspect.query("UPDATE bm.locations SET timezone = 'UTC' WHERE tenant_id=$1 AND id=$2", [tenant, locA]);
    }
  });
});
