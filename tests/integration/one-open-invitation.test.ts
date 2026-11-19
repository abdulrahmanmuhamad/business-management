import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, createDatabasePool, createEnrollmentInvitation, createLocation, createManagerInvite, createTenantFoundation,
  databaseErrorConstraint, provisionIdentity, provisionTenantPrimaryOwner, revokeManagerInvite, setManagerAccess
} from "@bm/database";

// Owner, 18 Nov 2026: one open invitation per email in a business (migration 160). Two open invitations for one
// person (one per store) could never both be accepted, and the list showed the person twice.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Tests require isolated test database URLs.");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), legal = randomUUID(), dolfield = randomUUID(), zone = "America/New_York";
let liberty = "", ownerSession = "", managerSession = "";
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
const email = () => `open-${randomUUID()}@example.test`;
const invite = (to: string, location: string, key: string = randomUUID()) =>
  createManagerInvite(pool, { sessionId: managerSession, email: to, role: "employee", locationId: location, expiresInHours: 24, idempotencyKey: key });
async function refusedWith(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (caught) { return databaseErrorConstraint(caught); }
  return undefined;
}

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legal, locationId: dolfield, tenantName: "Synthetic open invitations", legalEntityName: "Synthetic entity",
    locationName: "Dolfield [open-invite]", locationType: "gas_station", timezone: zone, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `oi-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  liberty = (await createLocation(pool, { sessionId: ownerSession, legalEntityId: legal, name: "Liberty [open-invite]", type: "gas_station", timezone: zone,
    businessDayCutoff: "00:00", currency: "USD", pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" }, idempotencyKey: randomUUID() })).id;
  const managerUser = await provisionIdentity(pool, { email: `oi-manager-${randomUUID()}@example.test`, name: "Mohamed", emailVerified: true });
  const manager = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: managerUser, role: "manager", idempotencyKey: randomUUID() });
  for (const location of [dolfield, liberty]) {
    await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: manager, locationId: location, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    await inspect.query("SELECT bm.grant_location_role_preset($1,$2,$3,'manager')", [tenant, manager, location]);
    await setManagerAccess(pool, { sessionId: ownerSession, locationId: location, membershipId: manager, area: "invite", on: true });
  }
  managerSession = await session(managerUser);
});

describe("one open invitation per email", () => {
  it("refuses a second open invitation for the same email, at any store, from a manager or the owner", async () => {
    const to = email(), key = randomUUID();
    const first = await invite(to, dolfield, key);
    expect(await refusedWith(invite(to, liberty))).toBe("user_enrollment_open_invitation");
    expect(await refusedWith(invite(` ${to.toUpperCase()} `, dolfield))).toBe("user_enrollment_open_invitation");
    expect(await refusedWith(createEnrollmentInvitation(pool, { sessionId: ownerSession, email: to, role: "employee", expiresInHours: 24, idempotencyKey: randomUUID() })))
      .toBe("user_enrollment_open_invitation");
    // A retry of the very same request is not a duplicate: it finds its own invitation and link.
    expect(await invite(to, dolfield, key)).toMatchObject({ id: first.id, secret: first.secret });
    const open = await inspect.query("SELECT 1 FROM bm.user_enrollment_invitations WHERE tenant_id=$1 AND recipient_email=$2", [tenant, to]);
    expect(open.rowCount).toBe(1);
  });

  it("refuses the owner's invitation first and then a manager's for the same email", async () => {
    const to = email();
    await createEnrollmentInvitation(pool, { sessionId: ownerSession, email: to, role: "employee", expiresInHours: 24, idempotencyKey: randomUUID() });
    expect(await refusedWith(invite(to, liberty))).toBe("user_enrollment_open_invitation");
  });

  it("allows a new invitation once the old one is revoked or expired, and for other emails", async () => {
    const to = email();
    const first = await invite(to, dolfield);
    expect(await refusedWith(invite(to, dolfield))).toBe("user_enrollment_open_invitation");
    await revokeManagerInvite(pool, { sessionId: managerSession, id: first.id, version: first.version });
    const second = await invite(to, liberty);
    expect(second.id).not.toBe(first.id);
    await inspect.query("UPDATE bm.user_enrollment_invitations SET created_at = statement_timestamp() - interval '2 hours', updated_at = statement_timestamp() - interval '2 hours', expires_at = statement_timestamp() - interval '1 minute' WHERE tenant_id=$1 AND id=$2", [tenant, second.id]);
    await expect(invite(to, dolfield)).resolves.toMatchObject({ secret: expect.any(String) });
    await expect(invite(email(), dolfield)).resolves.toMatchObject({ secret: expect.any(String) });
  });
});
