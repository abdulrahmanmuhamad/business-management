import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, createDatabasePool, createEnrollmentInvitation, createLegalEntity, createLocation, createTenantFoundation,
  databaseErrorConstraint, inviteAccountant, listAccountants, provisionIdentity, provisionTenantPrimaryOwner, readAccountantActivity,
  readAccountantMe, recordAccountantActivity, redeemEnrollmentInvitation, removeAccountant, resolvePolicyContext, updateAccountant,
  type AccountantScope
} from "@bm/database";

// Owner, 19 Nov 2026: an accountant looks at and downloads the numbers, never changes them (migration 165).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Tests require isolated test database URLs.");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), llcA = randomUUID(), sunny = randomUUID(), zone = "America/New_York";
let ownerUser = "", ownerSession = "", managerSession = "", llcB = "", park = "", dolfield = "";
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

async function session(userId: string, selectedTenant: string | null = tenant): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), selectedTenant]);
  return id;
}
async function refusedWith(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (caught) { return databaseErrorConstraint(caught) ?? (caught as { code?: string }).code; }
  return undefined;
}
const email = () => `acct-${randomUUID()}@example.test`;
const scope = (over: Partial<AccountantScope> = {}): AccountantScope => ({
  legal_entities: [], locations: [], areas: ["sales", "fuel", "payouts", "receipts", "pay", "cash", "lottery_ebt"], show_pay_rates: false, ends_on: null, ...over
});
const location = (legalEntityId: string, name: string) => createLocation(pool, { sessionId: ownerSession, legalEntityId, name, type: "gas_station", timezone: zone,
  businessDayCutoff: "00:00", currency: "USD", pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" }, idempotencyKey: randomUUID() });
/** The accountant opens the emailed link, proves the email and accepts. His session has no business selected. */
async function accept(to: string, secret: string): Promise<{ userId: string; sessionId: string }> {
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [to]);
  const userId = user.rows[0]?.id ?? "";
  const sessionId = await session(userId, null);
  expect(await redeemEnrollmentInvitation(pool, sessionId, secret, randomUUID())).toMatchObject({ state: "redeemed", accountant: true });
  return { userId, sessionId };
}

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: llcA, locationId: sunny, tenantName: "Synthetic accountant business", legalEntityName: "LLC A [acct]",
    locationName: "Sunny Crown [acct]", locationType: "gas_station", timezone: zone, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `acct-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  await location(llcA, "Liberty [acct]");
  llcB = (await createLegalEntity(pool, { sessionId: ownerSession, name: "LLC B [acct]", idempotencyKey: randomUUID() })).id;
  park = (await location(llcB, "Park [acct]")).id;
  dolfield = (await location(llcB, "Dolfield [acct]")).id;
  const managerUser = await provisionIdentity(pool, { email: `acct-manager-${randomUUID()}@example.test`, name: "Mohamed", emailVerified: true });
  const manager = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: managerUser, role: "manager", idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: manager, locationId: sunny, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  managerSession = await session(managerUser);
});

describe("accountant access", () => {
  it("the owner invites, the accountant accepts and sees one LLC (with later locations) plus one single location", async () => {
    const to = email(), key = randomUUID();
    const invited = await inviteAccountant(pool, { sessionId: ownerSession, email: to, expiresInHours: 72, idempotencyKey: key,
      scope: scope({ legal_entities: [llcA], locations: [park], show_pay_rates: true }) });
    // A retry is the same invitation, link and record.
    expect(await inviteAccountant(pool, { sessionId: ownerSession, email: to, expiresInHours: 72, idempotencyKey: key,
      scope: scope({ legal_entities: [llcA], locations: [park], show_pay_rates: true }) })).toMatchObject({ id: invited.id, secret: invited.secret, accountant_access_id: invited.accountant_access_id });
    const listed = await listAccountants(pool, ownerSession);
    expect(listed.items.find(item => item.id === invited.accountant_access_id)).toMatchObject({ status: "invited", name: null, invitation: { state: "pending" } });
    expect(listed.legal_entities.map(entity => entity.name)).toEqual(["LLC A [acct]", "LLC B [acct]"]);

    const { userId, sessionId } = await accept(to, invited.secret);
    const me = await readAccountantMe(pool, sessionId);
    expect(me).toMatchObject({ accountant: true, business: "Synthetic accountant business", show_pay_rates: true, ends_on: null });
    expect(me.legal_entities?.map(entity => [entity.name, entity.locations.map(item => item.name)])).toEqual([
      ["LLC A [acct]", ["Liberty [acct]", "Sunny Crown [acct]"]], ["LLC B [acct]", ["Park [acct]"]]]);
    // A location added to LLC A later is included; one added to LLC B is not.
    await location(llcA, "Zeta new [acct]");
    await location(llcB, "Omega new [acct]");
    const later = await readAccountantMe(pool, sessionId);
    expect(later.legal_entities?.flatMap(entity => entity.locations.map(item => item.name))).toEqual(["Liberty [acct]", "Sunny Crown [acct]", "Zeta new [acct]", "Park [acct]"]);

    // He is not a member: the business policy gives him nothing.
    const memberships = await inspect.query("SELECT 1 FROM bm.tenant_memberships WHERE tenant_id = $1 AND user_id = $2", [tenant, userId]);
    expect(memberships.rowCount).toBe(0);
    const policy = await resolvePolicyContext(pool, userId);
    expect(policy).toMatchObject({ pending: true, locations: [], grants: [] });
    expect(policy.tenantId).toBeUndefined();
  });

  it("only the primary owner manages accountants; a manager and a bare accountant invitation are refused", async () => {
    expect(await refusedWith(inviteAccountant(pool, { sessionId: managerSession, email: email(), expiresInHours: 24, idempotencyKey: randomUUID(), scope: scope({ locations: [sunny] }) }))).toBe("BM403");
    expect(await refusedWith(listAccountants(pool, managerSession))).toBe("BM403");
    // The ordinary invitation path cannot create an accountant invitation without its access record, even for the owner.
    expect(await refusedWith(createEnrollmentInvitation(pool, { sessionId: ownerSession, email: email(), role: "accountant" as never, expiresInHours: 24, idempotencyKey: randomUUID() }))).toBe("BM422");
  });

  it("refuses an empty or foreign scope, and receipts without payouts", async () => {
    const attempt = (s: AccountantScope) => refusedWith(inviteAccountant(pool, { sessionId: ownerSession, email: email(), expiresInHours: 24, idempotencyKey: randomUUID(), scope: s }));
    expect(await attempt(scope())).toBe("accountant_scope_invalid");
    expect(await attempt(scope({ locations: [randomUUID()] }))).toBe("accountant_scope_invalid");
    expect(await attempt(scope({ locations: [sunny], areas: [] }))).toBe("accountant_scope_invalid");
    expect(await attempt(scope({ locations: [sunny], areas: ["receipts"] }))).toBe("accountant_scope_invalid");
  });

  it("the owner changes areas and places, the last day ends access, and removal ends it at once", async () => {
    const to = email();
    const invited = await inviteAccountant(pool, { sessionId: ownerSession, email: to, expiresInHours: 24, idempotencyKey: randomUUID(), scope: scope({ locations: [sunny] }) });
    const { sessionId } = await accept(to, invited.secret);
    const item = (await listAccountants(pool, ownerSession)).items.find(entry => entry.id === invited.accountant_access_id);
    expect(item).toMatchObject({ status: "active", sees: ["Sunny Crown [acct]"] });
    const changed = await updateAccountant(pool, { sessionId: ownerSession, id: invited.accountant_access_id, version: item?.version ?? 0,
      scope: scope({ legal_entities: [llcB], areas: ["sales", "pay"], show_pay_rates: false }) });
    expect(await refusedWith(updateAccountant(pool, { sessionId: ownerSession, id: invited.accountant_access_id, version: item?.version ?? 0, scope: scope({ locations: [sunny] }) })))
      .toBe("accountant_version_conflict");
    const me = await readAccountantMe(pool, sessionId);
    expect(me.areas).toEqual(["pay", "sales"]);
    expect(me.legal_entities?.map(entity => entity.name)).toEqual(["LLC B [acct]"]);

    await updateAccountant(pool, { sessionId: ownerSession, id: invited.accountant_access_id, version: changed.version, scope: scope({ locations: [sunny], ends_on: "2020-01-31" }) });
    expect(await readAccountantMe(pool, sessionId)).toEqual({ accountant: false });
    const ended = (await listAccountants(pool, ownerSession)).items.find(entry => entry.id === invited.accountant_access_id);
    expect(ended?.expired).toBe(true);
    const restored = await updateAccountant(pool, { sessionId: ownerSession, id: invited.accountant_access_id, version: ended?.version ?? 0, scope: scope({ locations: [sunny] }) });
    expect(await readAccountantMe(pool, sessionId)).toMatchObject({ accountant: true });

    await removeAccountant(pool, { sessionId: ownerSession, id: invited.accountant_access_id, version: restored.version });
    expect(await readAccountantMe(pool, sessionId)).toEqual({ accountant: false });
    expect((await listAccountants(pool, ownerSession)).items.some(entry => entry.id === invited.accountant_access_id)).toBe(false);
  });

  it("withdrawing an invitation stops its link; the person can be invited again", async () => {
    const to = email();
    const first = await inviteAccountant(pool, { sessionId: ownerSession, email: to, expiresInHours: 24, idempotencyKey: randomUUID(), scope: scope({ locations: [sunny] }) });
    await removeAccountant(pool, { sessionId: ownerSession, id: first.accountant_access_id, version: 1 });
    const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [to]);
    const sessionId = await session(user.rows[0]?.id ?? "", null);
    expect(await redeemEnrollmentInvitation(pool, sessionId, first.secret, randomUUID())).toEqual({ state: "unavailable" });
    const second = await inviteAccountant(pool, { sessionId: ownerSession, email: to, expiresInHours: 24, idempotencyKey: randomUUID(), scope: scope({ locations: [dolfield] }) });
    expect(await redeemEnrollmentInvitation(pool, sessionId, second.secret, randomUUID())).toMatchObject({ state: "redeemed", accountant: true });
    expect((await readAccountantMe(pool, sessionId)).legal_entities?.[0]?.locations.map(item => item.name)).toEqual(["Dolfield [acct]"]);
  });

  it("a business member cannot be invited as an accountant, and an active accountant cannot be invited twice", async () => {
    const managerEmail = (await inspect.query<{ email: string }>(
      "SELECT u.email FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id = s.user_id WHERE s.id = $1", [managerSession])).rows[0]?.email ?? "";
    expect(await refusedWith(inviteAccountant(pool, { sessionId: ownerSession, email: managerEmail, expiresInHours: 24, idempotencyKey: randomUUID(), scope: scope({ locations: [sunny] }) })))
      .toBe("user_enrollment_existing_membership");
    const to = email();
    const first = await inviteAccountant(pool, { sessionId: ownerSession, email: to, expiresInHours: 24, idempotencyKey: randomUUID(), scope: scope({ locations: [sunny] }) });
    await accept(to, first.secret);
    expect(await refusedWith(inviteAccountant(pool, { sessionId: ownerSession, email: to, expiresInHours: 24, idempotencyKey: randomUUID(), scope: scope({ locations: [sunny] }) })))
      .toBe("accountant_already_active");
  });

  it("views and downloads are logged for the owner; repeated views within minutes are noted once", async () => {
    const to = email();
    const invited = await inviteAccountant(pool, { sessionId: ownerSession, email: to, expiresInHours: 24, idempotencyKey: randomUUID(), scope: scope({ locations: [sunny] }) });
    const { sessionId } = await accept(to, invited.secret);
    await recordAccountantActivity(pool, sessionId, "view", "Summary · October 2026 · All");
    await recordAccountantActivity(pool, sessionId, "view", "Summary · October 2026 · All");
    await recordAccountantActivity(pool, sessionId, "download", "Payouts · October 2026 · All");
    const activity = await readAccountantActivity(pool, ownerSession, invited.accountant_access_id);
    expect(activity.items.map(item => [item.action, item.subject])).toEqual([
      ["download", "Payouts · October 2026 · All"], ["view", "Summary · October 2026 · All"]]);
    expect(await refusedWith(recordAccountantActivity(pool, managerSession, "view", "x"))).toBe("BM403");
  });
});
