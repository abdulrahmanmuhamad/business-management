import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, changeLocationAssignment, createDatabasePool, createLocation, createManagerInvite, createTenantFoundation,
  pageLocationAccessSetup, provisionIdentity, provisionTenantPrimaryOwner, redeemEnrollmentInvitation, setManagerAccess
} from "@bm/database";

// Owner, 18 Nov 2026: a person invited to one store and then added to others can be moved off the store they were
// invited to by the manager, not only by the owner (migration 158). Before, the manager's Manage access panel left
// out anyone who also worked at another store, offered to create a second assignment and the server refused.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Tests require isolated test database URLs.");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), legal = randomUUID(), dolfield = randomUUID(), zone = "America/New_York";
let liberty = "", park = "", other = "", ownerUser = "", managerUser = "", managerSession = "", ahmed = "";
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
const listed = async (location: string, collection: "members" | "assignments") =>
  (await pageLocationAccessSetup(pool, { sessionId: managerSession, locationId: location, collection, limit: 100 })).items as readonly Record<string, unknown>[];

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legal, locationId: dolfield, tenantName: "Synthetic multi-store", legalEntityName: "Synthetic entity",
    locationName: "Dolfield [multi-store]", locationType: "gas_station", timezone: zone, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `mm-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  const owner = await session(ownerUser);
  const store = async (name: string) => (await createLocation(pool, { sessionId: owner, legalEntityId: legal, name, type: "gas_station", timezone: zone,
    businessDayCutoff: "00:00", currency: "USD", pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" }, idempotencyKey: randomUUID() })).id;
  liberty = await store("Liberty [multi-store]"); park = await store("Park Circle [multi-store]"); other = await store("Crown Belair [multi-store]");
  managerUser = await provisionIdentity(pool, { email: `mm-manager-${randomUUID()}@example.test`, name: "Mohamed", emailVerified: true });
  const manager = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: managerUser, role: "manager", idempotencyKey: randomUUID() });
  for (const location of [dolfield, liberty, park]) {
    await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: manager, locationId: location, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    await inspect.query("SELECT bm.grant_location_role_preset($1,$2,$3,'manager')", [tenant, manager, location]);
  }
  managerSession = await session(managerUser);
  await setManagerAccess(pool, { sessionId: owner, locationId: dolfield, membershipId: manager, area: "invite", on: true });

  // The manager invites Ahmed to Dolfield; Ahmed accepts.
  const email = `mm-ahmed-${randomUUID()}@example.test`;
  const created = await createManagerInvite(pool, { sessionId: managerSession, email, role: "employee", locationId: dolfield, expiresInHours: 24, idempotencyKey: randomUUID() });
  const user = (await inspect.query<{ id: string }>("UPDATE bm_auth.users SET name='Ahmed', email_verified=true WHERE email=$1 RETURNING id", [email])).rows[0];
  if (user === undefined) throw new Error("invited account missing");
  ahmed = String((await redeemEnrollmentInvitation(pool, await session(user.id), created.secret, randomUUID())).membership_id);
});

describe("a manager moves a new person between their stores", () => {
  it("adds Liberty and Park Circle, still sees the Dolfield assignment, and ends it", async () => {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: zone });
    for (const location of [liberty, park]) {
      await assignLocation(pool, { tenantId: tenant, actorUserId: managerUser, membershipId: ahmed, locationId: location, role: "employee", activeFrom: today, idempotencyKey: randomUUID() });
    }
    // Every one of the three stores lists Ahmed and his record there, although he works at the other two as well.
    for (const location of [dolfield, liberty, park]) {
      expect((await listed(location, "members")).map((row) => row.id)).toContain(ahmed);
      expect((await listed(location, "assignments")).filter((row) => row.membership_id === ahmed)).toEqual([
        expect.objectContaining({ location_id: location, status: "active", role: "employee" })]);
    }
    const record = (await listed(dolfield, "assignments")).find((row) => row.membership_id === ahmed);
    if (record === undefined) throw new Error("Dolfield record missing");
    await changeLocationAssignment(pool, { tenantId: tenant, actorUserId: managerUser, assignmentId: String(record.id), role: "employee", status: "inactive",
      activeFrom: String(record.active_from), expectedVersion: Number(record.version), idempotencyKey: randomUUID() });

    const after = await inspect.query<{ location_id: string; status: string }>(
      "SELECT location_id, status FROM bm.employee_location_assignments WHERE employee_membership_id=$1", [ahmed]);
    expect(Object.fromEntries(after.rows.map((row) => [row.location_id, row.status]))).toEqual({ [dolfield]: "inactive", [liberty]: "active", [park]: "active" });
    expect((await listed(dolfield, "assignments")).find((row) => row.membership_id === ahmed)).toMatchObject({ status: "inactive" });
  });

  it("still lists nobody from a store the manager does not run", async () => {
    await expect(pageLocationAccessSetup(pool, { sessionId: managerSession, locationId: other, collection: "assignments", limit: 100 })).rejects.toBeDefined();
  });
});
