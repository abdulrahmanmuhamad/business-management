import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, changeMembership, createDatabasePool, createTenantFoundation, provisionIdentity,
  provisionTenantPrimaryOwner, readAuthorizedLocationAbout
} from "@bm/database";

// Owner, 17 Nov 2026: promoting an employee to Manager left them at no location ("failed to fetch" on every page).
// Moving between Employee and Manager now keeps them at their locations with the new role's standard access (migration 153).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "";

async function person(name: string, role: "employee" | "manager") {
  const user = await provisionIdentity(pool, { email: `rc-${name}-${randomUUID()}@example.test`, name, emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: membership, locationId: location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { user, membership, relation };
}
const version = async (membership: string) => Number((await inspect.query<{ version: number }>("SELECT version FROM bm.tenant_memberships WHERE id=$1", [membership])).rows[0]?.version);
const change = async (membership: string, role: "employee" | "manager" | "partner", status: "active" | "suspended" = "active") =>
  changeMembership(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: membership, role, status, expectedVersion: await version(membership), idempotencyKey: randomUUID() });
const assignment = async (relation: string) => (await inspect.query<{ status: string; location_role: string }>(
  "SELECT status, location_role FROM bm.employee_location_assignments WHERE id=$1", [relation])).rows[0];
const grants = async (membership: string) => (await inspect.query<{ feature: string; actions: string[] }>(
  "SELECT feature, actions FROM bm.permission_grants WHERE membership_id=$1 AND location_id=$2 AND revoked_at IS NULL ORDER BY feature", [membership, location])).rows;

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic roles [full managers]", legalEntityName: "Synthetic entity",
    locationName: "Role station [full managers]", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `rc-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("changing between Employee and Manager keeps the person at their locations", () => {
  it("promotes an employee: still active at the store, as a manager, with the manager preset and store details", async () => {
    const promoted = await person("promoted", "employee");
    await change(promoted.membership, "manager");
    expect(await assignment(promoted.relation)).toEqual({ status: "active", location_role: "manager" });
    // Migration 154: a manager holds every module the owner holds at the store (not Platform support).
    expect((await grants(promoted.membership)).map((grant) => grant.feature)).toEqual(
      ["about", "advances", "bank_card_data", "employee_rates", "evidence", "financial_reports", "integration_settings", "location_assignments",
        "margins", "memberships", "operations", "payroll", "permissions", "profitability", "retention", "sales_categories", "schedules", "tax_review_flags"]);
    expect((await grants(promoted.membership)).find((grant) => grant.feature === "operations")?.actions).toEqual(
      ["view", "create", "edit", "cancel", "approve", "export", "manage_settings", "manage_assignments"]);
    const about = await readAuthorizedLocationAbout(pool, { tenantId: tenant, actorUserId: promoted.user, locationId: location });
    expect(about?.name).toBe("Role station [full managers]");
    const audit = await inspect.query("SELECT 1 FROM bm.audit_events WHERE record_id=$1 AND action='membership.role_carried_to_locations'", [promoted.membership]);
    expect(audit.rowCount).toBe(1);
  });

  it("moves a manager back to employee with the employee defaults only", async () => {
    const demoted = await person("demoted", "manager");
    await change(demoted.membership, "employee");
    expect(await assignment(demoted.relation)).toEqual({ status: "active", location_role: "employee" });
    expect((await grants(demoted.membership)).map((grant) => grant.feature)).toEqual(["about", "operations", "schedules"]);
    expect((await grants(demoted.membership)).find((grant) => grant.feature === "operations")?.actions).toEqual(["view", "create", "edit", "cancel"]);
  });

  it("still ends all location access for Partner, suspension and revocation", async () => {
    const partner = await person("partner", "employee");
    await change(partner.membership, "partner");
    expect((await assignment(partner.relation))?.status).toBe("inactive");
    const suspended = await person("suspended", "manager");
    await change(suspended.membership, "manager", "suspended");
    expect((await assignment(suspended.relation))?.status).toBe("inactive");
    expect(await grants(suspended.membership)).toEqual([]);
  });

  it("repairs someone already switched off by an earlier role change, and nobody else", async () => {
    const stranded = await person("stranded", "employee"), ended = await person("ended", "employee");
    // What the old code left behind: role changed and the assignment switched off in the same transaction.
    for (const target of [stranded, ended]) {
      await inspect.query(`UPDATE bm.tenant_memberships SET role='manager', version=version+1, updated_at='2026-11-17T12:00:00Z' WHERE id=$1`, [target.membership]);
      await inspect.query(`UPDATE bm.employee_location_assignments SET status='inactive', version=version+1, updated_at='2026-11-17T12:00:00Z' WHERE id=$1`, [target.relation]);
    }
    // Someone the owner deliberately ended later (different moment) stays off.
    await inspect.query(`UPDATE bm.employee_location_assignments SET updated_at='2026-11-17T13:00:00Z' WHERE id=$1`, [ended.relation]);
    const migration = readFileSync(resolve(process.cwd(), "packages/database/migrations/153_role_change_keeps_locations.sql"), "utf8");
    const repair = migration.slice(migration.indexOf("DO $repair$"), migration.indexOf("$repair$;") + "$repair$;".length);
    await inspect.query(repair);
    expect(await assignment(stranded.relation)).toEqual({ status: "active", location_role: "manager" });
    expect((await grants(stranded.membership)).map((grant) => grant.feature)).toContain("operations");
    expect((await assignment(ended.relation))?.status).toBe("inactive");
  });
});
