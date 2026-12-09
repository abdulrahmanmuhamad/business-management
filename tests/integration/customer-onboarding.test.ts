import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptCustomerSetup, addTenantMembership, assignLocation, createDatabasePool, createTenantFoundation, enrollmentEmailEligible, provisionCustomerSetup, provisionIdentity,
  provisionTenantPrimaryOwner, readFormDraft, saveFormDraft,
  readBusinessDirectory, readCustomerLifecycle, readCustomerSetup, readOwnCustomerSetups, readSetupReadiness,
  resolvePolicyContext, selectSessionBusiness, startCustomerSetup, transitionCustomerLifecycle,
  type CustomerSetup, type CustomerSetupIntent
} from "../../packages/database/src/index.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (!runtimeUrl || !migrationUrl) throw new Error("Customer onboarding tests require isolated database URLs.");
const runtime = createDatabasePool(runtimeUrl), inspector = createDatabasePool(migrationUrl);
let operatorId: string, operatorSession: string, ownerId: string, ownerSession: string, strangerSession: string;
let first: CustomerSetup, second: CustomerSetup;
const suffix = randomUUID();
const ownerEmail = `customer-owner-${suffix}@example.test`;
const intent = (name: string, email = ownerEmail): CustomerSetupIntent => ({ owner_email: email, business_name: `${name} ${suffix}`,
  legal_name: `${name} ${suffix} LLC`, location_name: `${name} ${suffix} store`, location_type: "gas_station", timezone: "America/New_York" });

function required(value: string | null): string { if (value === null) throw new Error("Expected completed provision identity"); return value; }

async function session(userId: string, authMethod = "passkey") {
  const id = randomUUID();
  await inspector.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at)
    VALUES($1,$2,$3,clock_timestamp()+interval '4 hours',$4,clock_timestamp())`, [id, userId, randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""), authMethod]);
  return id;
}

beforeAll(async () => {
  operatorId = await provisionIdentity(runtime, { email: `customer-operator-${suffix}@example.test`, name: "Customer operator", emailVerified: true });
  await inspector.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)", [operatorId]);
  operatorSession = await session(operatorId);
  const stranger = await provisionIdentity(runtime, { email: `customer-stranger-${suffix}@example.test`, name: "Unrelated person", emailVerified: true });
  strangerSession = await session(stranger);
});
afterAll(async () => { await runtime.end(); await inspector.end(); });

describe("SV-01 repeatable customer setup", () => {
  it("requires actual verified passkey operator authority and never exposes a pending request to another person", async () => {
    await expect(startCustomerSetup(runtime, strangerSession, intent("Refused customer"), randomUUID())).rejects.toMatchObject({ code: "BM404" });
    await expect(startCustomerSetup(runtime, await session(operatorId, "email_otp"), intent("Refused without passkey"), randomUUID())).rejects.toMatchObject({ code: "BM404" });
    first = await startCustomerSetup(runtime, operatorSession, intent("Synthetic customer A"), randomUUID());
    ownerId = first.owner_user_id;
    expect(first).toMatchObject({ state: "awaiting_owner_verification", tenant_id: null, owner_verified: false, setup_status: "not_provisioned" });
    expect(await enrollmentEmailEligible(runtime, ownerEmail)).toBe(true);
    expect((await readOwnCustomerSetups(runtime, strangerSession)).items).toEqual([]);
    await expect(acceptCustomerSetup(runtime, strangerSession, first.id)).rejects.toMatchObject({ code: "BM404" });
    await expect(readCustomerSetup(runtime, strangerSession, first.id)).rejects.toMatchObject({ code: "BM404" });
    await expect(provisionCustomerSetup(runtime, operatorSession, first.id)).rejects.toMatchObject({ code: "BM409" });
    expect((await inspector.query("SELECT count(*)::int n FROM bm.tenants WHERE name=$1",[first.business_name])).rows[0]?.n).toBe(0);
  });

  it("resumes after verified-identity fixture and explicit immutable-intent acceptance", async () => {
    // Identity verification itself belongs to the existing Better Auth OTP flow.
    // This isolated SQL fixture represents the verified result, not a live email.
    await inspector.query("UPDATE bm_auth.users SET email_verified=true WHERE id=$1", [ownerId]);
    ownerSession = await session(ownerId, "email_otp");
    expect((await readCustomerSetup(runtime, operatorSession, first.id)).state).toBe("awaiting_owner_acceptance");
    await expect(provisionCustomerSetup(runtime, operatorSession, first.id)).rejects.toMatchObject({ code: "BM409" });
    const accepted = await acceptCustomerSetup(runtime, ownerSession, first.id);
    expect(accepted.state).toBe("ready_to_provision");
    expect((await acceptCustomerSetup(runtime, ownerSession, first.id)).owner_accepted_at).toBe(accepted.owner_accepted_at);
    const [a, b] = await Promise.all([provisionCustomerSetup(runtime, operatorSession, first.id), provisionCustomerSetup(runtime, operatorSession, first.id)]);
    expect(a).toEqual(b); first = a;
    expect(first).toMatchObject({ state: "provisioned", owner_user_id: ownerId, setup_status: "not_evaluated" });
    expect((await provisionCustomerSetup(runtime, operatorSession, first.id)).tenant_id).toBe(first.tenant_id);
    expect((await inspector.query("SELECT count(*)::int n FROM bm.tenants WHERE id=$1", [first.tenant_id])).rows[0]?.n).toBe(1);
    expect((await inspector.query("SELECT count(*)::int n FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [first.tenant_id, operatorId])).rows[0]?.n).toBe(0);
    expect((await inspector.query("SELECT required FROM bm.location_entry_photo_rule WHERE tenant_id=$1 AND location_id=$2", [first.tenant_id,first.location_id])).rows[0]?.required).toBe(true);
    expect((await resolvePolicyContext(runtime, operatorId)).pending).toBe(true);
    await selectSessionBusiness(runtime, ownerSession, required(first.tenant_id));
    expect((await readSetupReadiness(runtime, ownerSession, [required(first.location_id)])).items[0]?.status).not.toBe("ready");
    const lifecycle = await readCustomerLifecycle(runtime, ownerSession, required(first.tenant_id));
    expect(lifecycle).toMatchObject({ commercial_customer: true, state: "trial", writes_allowed: true, automatic_deletion: false });
  });

  it("provisions an unrelated primary owner and keeps a shared person's different roles and draft scopes separate", async () => {
    const independentId = await provisionIdentity(runtime, { email: `independent-${suffix}@example.test`, name: "Unrelated customer owner", emailVerified: true });
    const independentSession = await session(independentId);
    const request = await startCustomerSetup(runtime, operatorSession, intent("Unrelated synthetic customer C", `independent-${suffix}@example.test`), randomUUID());
    await expect(acceptCustomerSetup(runtime, ownerSession, request.id)).rejects.toMatchObject({ code: "BM404" });
    await acceptCustomerSetup(runtime, independentSession, request.id);
    const customer = await provisionCustomerSetup(runtime, operatorSession, request.id);
    expect(customer.owner_user_id).not.toBe(ownerId);
    await selectSessionBusiness(runtime, independentSession, required(customer.tenant_id));
    const memberId = await addTenantMembership(runtime, { tenantId: required(customer.tenant_id), actorUserId: independentId, subjectUserId: ownerId,
      role: "employee", idempotencyKey: randomUUID() });
    await assignLocation(runtime, { tenantId: required(customer.tenant_id), actorUserId: independentId, membershipId: memberId,
      locationId: required(customer.location_id), role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    const firstPolicy = await resolvePolicyContext(runtime, ownerId, { selectedTenantId: required(first.tenant_id) });
    const otherPolicy = await resolvePolicyContext(runtime, ownerId, { selectedTenantId: required(customer.tenant_id) });
    expect(firstPolicy.membership?.role).toBe("primary_owner");
    expect(otherPolicy.membership?.role).toBe("employee");
    expect(otherPolicy.grants.some(grant => grant.feature === "payroll")).toBe(false);
    const draft = { kind: "operations.safe-drop", scope: "identical-scope", data: { amount: "12.34", notes: "A only" }, expectedRevision: 0 };
    await selectSessionBusiness(runtime, ownerSession, required(first.tenant_id));
    await saveFormDraft(runtime, { ...draft, sessionId: ownerSession, locationId: required(first.location_id) });
    await selectSessionBusiness(runtime, ownerSession, required(customer.tenant_id));
    await expect(readFormDraft(runtime, { sessionId: ownerSession, locationId: required(first.location_id), kind: draft.kind, scope: draft.scope })).rejects.toMatchObject({ code: "BM404" });
    expect((await readFormDraft(runtime, { sessionId: ownerSession, locationId: required(customer.location_id), kind: draft.kind, scope: draft.scope })).draft).toBeNull();
    await saveFormDraft(runtime, { ...draft, sessionId: ownerSession, locationId: required(customer.location_id), data: { amount: "56.78", notes: "C only" } });
    await selectSessionBusiness(runtime, ownerSession, required(first.tenant_id));
    expect((await readFormDraft(runtime, { sessionId: ownerSession, locationId: required(first.location_id), kind: draft.kind, scope: draft.scope })).draft?.data).toEqual(draft.data);
    expect((await readBusinessDirectory(runtime, independentSession)).map(item => item.tenant_id)).toEqual([customer.tenant_id]);
    expect((await inspector.query("SELECT count(*)::int n FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [customer.tenant_id,operatorId])).rows[0]?.n).toBe(0);
  });

  it("converges concurrent request retries, refuses changed intent, and creates two independent customers for one verified person", async () => {
    const key = randomUUID(), request = intent("Synthetic customer B");
    const [a, b] = await Promise.all([startCustomerSetup(runtime, operatorSession, request, key), startCustomerSetup(runtime, operatorSession, request, key)]);
    expect(a.id).toBe(b.id);
    await expect(startCustomerSetup(runtime, operatorSession, { ...request, location_name: "Changed location" }, key)).rejects.toMatchObject({ code: "BM409" });
    expect(a).toMatchObject({ owner_user_id: ownerId, owner_verified: true, state: "awaiting_owner_acceptance" });
    await acceptCustomerSetup(runtime, ownerSession, a.id);
    second = await provisionCustomerSetup(runtime, operatorSession, a.id);
    expect(second.tenant_id).not.toBe(first.tenant_id);
    expect(second.location_id).not.toBe(first.location_id);
    const businesses = await readBusinessDirectory(runtime, ownerSession);
    expect(businesses.map(item => item.tenant_id)).toEqual(expect.arrayContaining([first.tenant_id, second.tenant_id]));
    await expect(readCustomerLifecycle(runtime, ownerSession, required(second.tenant_id))).rejects.toMatchObject({ code: "BM404" });
    await selectSessionBusiness(runtime, ownerSession, required(second.tenant_id));
    expect((await readCustomerLifecycle(runtime, ownerSession, required(second.tenant_id))).state).toBe("trial");
    await expect(readCustomerLifecycle(runtime, strangerSession, required(second.tenant_id))).rejects.toMatchObject({ code: "BM404" });
    expect((await inspector.query("SELECT count(*)::int n FROM bm.tenant_memberships WHERE tenant_id=ANY($1::uuid[]) AND user_id=$2", [[first.tenant_id, second.tenant_id], ownerId])).rows[0]?.n).toBe(2);
  });

  it("rolls back every provisioned record on failure while keeping resumable accepted setup and the same command identity", async () => {
    const request = await startCustomerSetup(runtime, operatorSession, intent(`Failure rollback ${suffix}`), randomUUID());
    await acceptCustomerSetup(runtime, ownerSession, request.id);
    const trigger = `customer_test_${suffix.replaceAll("-", "")}`;
    await inspector.query(`CREATE FUNCTION bm.${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.name = '${request.location_name}' THEN RAISE EXCEPTION 'synthetic provision failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER ${trigger} AFTER INSERT ON bm.locations FOR EACH ROW EXECUTE FUNCTION bm.${trigger}()`);
    try {
      await expect(provisionCustomerSetup(runtime, operatorSession, request.id)).rejects.toMatchObject({ code: "P0001" });
      expect((await inspector.query("SELECT count(*)::int n FROM bm.tenants WHERE name=$1", [request.business_name])).rows[0]?.n).toBe(0);
      expect((await inspector.query("SELECT count(*)::int n FROM bm.legal_entities WHERE name=$1", [request.legal_name])).rows[0]?.n).toBe(0);
      expect((await readCustomerSetup(runtime, operatorSession, request.id)).state).toBe("ready_to_provision");
    } finally { await inspector.query(`DROP TRIGGER ${trigger} ON bm.locations; DROP FUNCTION bm.${trigger}()`); }
    expect((await provisionCustomerSetup(runtime, operatorSession, request.id)).state).toBe("provisioned");
  });

  it("rechecks verification, account status, operator revocation and expiry on replays", async () => {
    await inspector.query("UPDATE bm_auth.users SET status='suspended' WHERE id=$1", [ownerId]);
    await expect(provisionCustomerSetup(runtime, operatorSession, first.id)).rejects.toMatchObject({ code: "BM409" });
    await inspector.query("UPDATE bm_auth.users SET status='active' WHERE id=$1", [ownerId]);
    const expired = await startCustomerSetup(runtime, operatorSession, intent("Expired setup"), randomUUID());
    await acceptCustomerSetup(runtime, ownerSession, expired.id);
    await inspector.query("UPDATE bm.customer_setups SET created_at=clock_timestamp()-interval '8 days',expires_at=clock_timestamp()-interval '1 day' WHERE id=$1", [expired.id]);
    await expect(provisionCustomerSetup(runtime, operatorSession, expired.id)).rejects.toMatchObject({ code: "BM409" });
    await inspector.query("UPDATE bm_auth.platform_administrators SET status='suspended' WHERE user_id=$1", [operatorId]);
    await expect(provisionCustomerSetup(runtime, operatorSession, first.id)).rejects.toMatchObject({ code: "BM404" });
    await inspector.query("UPDATE bm_auth.platform_administrators SET status='active' WHERE user_id=$1", [operatorId]);
    const reused = await runtime.connect();
    try {
      await reused.query("BEGIN; SET LOCAL ROLE bm_app");
      await reused.query("SELECT set_config('app.tenant_id',$1,true)", [first.tenant_id]);
      await expect(reused.query("SELECT * FROM bm.customer_accounts")).rejects.toMatchObject({ code: "42501" });
      await reused.query("ROLLBACK");
    } finally { reused.release(); }
  });
});

describe("SV-03 lifecycle foundation", () => {
  it("retains history and access rights independently of membership and keeps internal tenants exempt", async () => {
    const internalTenant = randomUUID(), entityId = randomUUID(), locationId = randomUUID();
    await createTenantFoundation(runtime, { tenantId: internalTenant, legalEntityId: entityId, locationId, tenantName: "Existing internal synthetic tenant",
      legalEntityName: "Internal LLC", locationName: "Internal store", locationType: "restaurant", timezone: "UTC", currency: "USD", currencyPrecision: 2,
      pncWindowCutoff: "22:00:00", businessDayCutoff: "00:00:00" });
    await provisionTenantPrimaryOwner(runtime, internalTenant, ownerId);
    await selectSessionBusiness(runtime, ownerSession, internalTenant);
    expect(await readCustomerLifecycle(runtime, ownerSession, internalTenant)).toMatchObject({ commercial_customer: false, state: "active", version: 0,
      writes_allowed: true, reads_allowed: true, export_allowed: true, recovery_allowed: true });
    await expect(transitionCustomerLifecycle(runtime, { sessionId: operatorSession, tenantId: internalTenant, state: "canceled", effectiveAt: new Date().toISOString(),
      graceEndsAt: null, expectedVersion: 0, reason: "Must not commercially restrict internal tenant", idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "BM404" });
    await selectSessionBusiness(runtime, ownerSession, required(first.tenant_id));
    const when = new Date(Date.now()).toISOString(), key = randomUUID();
    const input = { sessionId: operatorSession, tenantId: required(first.tenant_id), state: "suspended" as const,
      effectiveAt: when, graceEndsAt: null, expectedVersion: 1, reason: "Synthetic lifecycle test", idempotencyKey: key };
    const suspended = await transitionCustomerLifecycle(runtime, input);
    expect(suspended).toMatchObject({ state: "suspended", writes_allowed: false, reads_allowed: true, export_allowed: true, recovery_allowed: true, automatic_deletion: false });
    expect(await transitionCustomerLifecycle(runtime, input)).toEqual(suspended);
    await expect(transitionCustomerLifecycle(runtime, { ...input, state: "canceled" })).rejects.toMatchObject({ code: "BM409" });
    expect((await readCustomerLifecycle(runtime, ownerSession, required(first.tenant_id))).state).toBe("suspended");
    expect((await inspector.query("SELECT status FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [first.tenant_id, ownerId])).rows[0]?.status).toBe("active");
    expect((await inspector.query("SELECT state FROM bm.customer_lifecycle_events WHERE tenant_id=$1 ORDER BY version", [first.tenant_id])).rows.map(row => row.state)).toEqual(["trial", "suspended"]);
    expect((await readCustomerLifecycle(runtime, await session(ownerId), required(second.tenant_id)).catch(error => ({ code: error.code })))).toEqual({ code: "BM404" });
  });

  it("serializes lifecycle changes by version and preserves an explicit grace period", async () => {
    const when = new Date(Date.now()).toISOString(), grace = new Date(Date.now() + 3600000).toISOString();
    const results = await Promise.allSettled(["past_due", "active"].map(state => transitionCustomerLifecycle(runtime, { sessionId: operatorSession,
      tenantId: required(second.tenant_id), state: state as "past_due" | "active", effectiveAt: when, graceEndsAt: state === "past_due" ? grace : null,
      expectedVersion: 1, reason: "Synthetic concurrent change", idempotencyKey: randomUUID() })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect((await inspector.query("SELECT version FROM bm.customer_accounts WHERE tenant_id=$1", [second.tenant_id])).rows[0]?.version).toBe(2);
    expect((await inspector.query("SELECT count(*)::int n FROM bm.tenants WHERE id=ANY($1::uuid[])", [[first.tenant_id, second.tenant_id]])).rows[0]?.n).toBe(2);
  });
});
