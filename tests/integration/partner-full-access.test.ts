import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addTenantMembership, changeMembership, createDatabasePool, createEnrollmentInvitation, provisionIdentity, redeemEnrollmentInvitation,
  resolvePolicyContext, revokePermission } from "@bm/database";
import { permissionFeatures } from "@bm/domain";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// Owner, 21 Dec 2026: a partner gets the owner's access however they are added (migration 280).
if (existsSync(".env")) process.loadEnvFile(".env");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

const everything = [...permissionFeatures].sort();
let t: Awaited<ReturnType<typeof createPosMigrationTenant>>, ownerSession = "";
beforeAll(async () => {
  t = await createPosMigrationTenant(pool, `Partner ${randomUUID().slice(0, 6)}`);
  ownerSession = await session(t.owner.userId, t.tenantId);
});

async function session(userId: string, tenant: string | null): Promise<string> {
  const id = randomUUID();
  await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
const person = () => provisionIdentity(pool, { email: `partner-${randomUUID()}@example.invalid`, name: "Synthetic partner", emailVerified: true });
const add = async (role: "partner" | "employee") => {
  const userId = await person();
  return { userId, id: await addTenantMembership(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, subjectUserId: userId, role, idempotencyKey: randomUUID() }) };
};
async function invite(sessionId: string, role: "partner" | "employee" = "partner") {
  const email = `invited-${randomUUID()}@example.invalid`;
  const made = await createEnrollmentInvitation(pool, { sessionId, email, role, expiresInHours: 24, idempotencyKey: randomUUID() });
  const found = await inspect.query<{ id: string }>("UPDATE bm_auth.users SET email_verified=true WHERE email=$1 RETURNING id", [email]);
  const userId = found.rows[0]?.id ?? "";
  const result = await redeemEnrollmentInvitation(pool, await session(userId, null), made.secret, randomUUID());
  expect(result).toMatchObject({ state: "redeemed" });
  return { userId, id: String(result.membership_id) };
}
/** What the app really lets them use: only grants whose delegation chain holds. */
const features = async (userId: string) => {
  const policy = await resolvePolicyContext(pool, userId, t.tenantId);
  return [...new Set(policy.grants.filter(grant => grant.locationId === null).map(grant => grant.feature))].sort();
};
async function change(id: string, role: "partner" | "employee", status: "active" | "suspended") {
  const row = await inspect.query<{ version: number }>("SELECT version FROM bm.tenant_memberships WHERE id=$1", [id]);
  await changeMembership(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, membershipId: id, role, status, expectedVersion: row.rows[0]?.version ?? 0, idempotencyKey: randomUUID() });
}
async function takeAway(id: string, feature: string) {
  const row = await inspect.query<{ id: string; version: number }>("SELECT id,version FROM bm.permission_grants WHERE membership_id=$1 AND feature=$2 AND revoked_at IS NULL", [id, feature]);
  const grant = row.rows[0]; if (grant === undefined) throw new Error("grant missing");
  await revokePermission(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, grantId: grant.id, expectedVersion: grant.version, idempotencyKey: randomUUID() });
}

describe("partner access", () => {
  it("an invited partner has everything the owner has, and can invite people", async () => {
    const partner = await invite(ownerSession);
    expect(await features(t.owner.userId)).toEqual(everything);
    expect(await features(partner.userId)).toEqual(everything);
    const employee = await invite(await session(partner.userId, t.tenantId), "employee");
    expect(await features(employee.userId)).toEqual([]);
  });

  it("an existing account and a role change give the same access", async () => {
    expect(await features((await add("partner")).userId)).toEqual(everything);
    const employee = await add("employee");
    await change(employee.id, "partner", "active");
    expect(await features(employee.userId)).toEqual(everything);
  });

  it("suspending ends all of it and coming back restores it; leaving the role ends it", async () => {
    const partner = await invite(ownerSession);
    await change(partner.id, "partner", "suspended");
    const left = await inspect.query("SELECT 1 FROM bm.permission_grants WHERE membership_id=$1 AND revoked_at IS NULL", [partner.id]);
    expect(left.rowCount).toBe(0);
    await change(partner.id, "partner", "active");
    expect(await features(partner.userId)).toEqual(everything);
    await change(partner.id, "employee", "active");
    expect(await features(partner.userId)).toEqual([]);
  });

  it("a restricted partner never hands down more than they hold", async () => {
    const restricted = await invite(ownerSession);
    await takeAway(restricted.id, "payroll"); await takeAway(restricted.id, "operations");
    const allowed = everything.filter(feature => feature !== "payroll" && feature !== "operations");
    const sid = await session(restricted.userId, t.tenantId);
    expect(await features((await invite(sid)).userId)).toEqual(allowed);
    const userId = await person();
    await addTenantMembership(pool, { tenantId: t.tenantId, actorUserId: restricted.userId, subjectUserId: userId, role: "partner", idempotencyKey: randomUUID() });
    expect(await features(userId)).toEqual(allowed);
  });

  it("the one-time repair fixes empty and old untouched partners and leaves edited ones alone", async () => {
    const sql = readFileSync("packages/database/migrations/280_partner_full_access.sql", "utf8");
    const repair = /DO \$repair\$[\s\S]*?\$repair\$;/u.exec(sql)?.[0] ?? "";
    const old = everything.filter(feature => !["schedules", "operations", "advances", "retention", "sales_categories"].includes(feature));
    const bare = async () => {
      const userId = await person(), id = randomUUID();
      await inspect.query("INSERT INTO bm.tenant_memberships (tenant_id,id,user_id,role,status,protected_primary,activated_at) VALUES ($1,$2,$3,'partner','active',false,clock_timestamp())", [t.tenantId, id, userId]);
      return { userId, id };
    };
    const legacy = async () => {
      const partner = await bare();
      await inspect.query(`INSERT INTO bm.permission_grants (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,granted_by_membership_id,grant_source)
        SELECT $1,gen_random_uuid(),$2,NULL,f,ARRAY['view','create','edit','cancel','approve','export','manage_settings','manage_assignments'],ARRAY['*'],true,
          (SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND role='primary_owner'),'role_template' FROM unnest($3::text[]) f`, [t.tenantId, partner.id, old]);
      return partner;
    };
    const empty = await bare(), untouched = await legacy(), edited = await legacy();
    await takeAway(edited.id, "payroll");
    await inspect.query(repair);
    expect(await features(empty.userId)).toEqual(everything);
    expect(await features(untouched.userId)).toEqual(everything);
    expect(await features(edited.userId)).toEqual(old.filter(feature => feature !== "payroll"));
  });
});
