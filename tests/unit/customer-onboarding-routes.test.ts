import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const mocks = vi.hoisted(() => ({ getSession: vi.fn(), current: vi.fn(), start: vi.fn(), list: vi.fn(), own: vi.fn(), accept: vi.fn(), provision: vi.fn(), select: vi.fn(), pool: { synthetic: true } }));
vi.mock("../../apps/web/lib/auth", () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock("../../apps/web/lib/server-context", () => ({ policyPool: () => mocks.pool, authenticatedContext: mocks.current }));
vi.mock("@bm/database", () => ({
  startRecoverableCustomerSetup: mocks.start, readOperatorCustomerSetupRecovery: mocks.list,
  readOwnCustomerSetupReview: mocks.own,
  acceptCustomerSetup: mocks.accept, provisionCustomerSetup: mocks.provision, selectSessionBusiness: mocks.select,
  readCustomerLifecycle: vi.fn(), readCustomerSetup: vi.fn(), readOwnCustomerSetups: vi.fn(), startCustomerSetup: vi.fn(), transitionCustomerLifecycle: vi.fn(),
  databaseErrorCode: (error: { code?: string }) => error?.code ?? "UNKNOWN"
}));
import { customerOnboardingGET, customerOnboardingPOST, ownCustomerOnboardingGET } from "../../apps/web/lib/customer-onboarding-routes";
import { acceptCustomerSetupPOST, customerProvisionPOST } from "../../apps/web/lib/customer-routes";
import { POST as selectBusinessPOST } from "../../apps/web/app/api/v1/session/tenant/route";

const origin = "http://localhost:3100", sid = "10000000-0000-4000-8000-000000000001";
const userId = "20000000-0000-4000-8000-000000000002", setupId = "30000000-0000-4000-8000-000000000003";
const intent = { owner_email: "owner@example.invalid", business_name: "Synthetic business", legal_name: "Synthetic LLC",
  location_name: "Synthetic location", location_type: "gas_station", timezone: "America/New_York", business_day_cutoff: "04:00", pnc_window_cutoff: "22:00" };
const recovery = { setup: { id: setupId }, intent, command_key: "original-key-123", intent_sha256: "a".repeat(64) };
function post(body: unknown = intent, extra: Record<string, string> = {}) {
  return new Request(`${origin}/api/v1/platform/customer-onboarding`, { method: "POST", headers: {
    origin, "content-type": "application/json", "idempotency-key": "original-key-123", "x-bm-expected-session": sid, ...extra
  }, body: JSON.stringify(body) });
}
function get(query = "") {
  return new Request(`${origin}/api/v1/platform/customer-onboarding${query}`, { headers: { "sec-fetch-site": "same-origin", "x-bm-expected-session": sid } });
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("BETTER_AUTH_URL", origin);
  vi.stubEnv("CUSTOMER_ONBOARDING_UI_ENABLED", "true");
  vi.stubEnv("CUSTOMER_ONBOARDING_UI_ALLOWED_USERS", userId);
  mocks.getSession.mockResolvedValue({ session: { id: sid, expiresAt: new Date(Date.now() + 60_000) }, user: { id: userId } });
  mocks.current.mockResolvedValue({ session: { session: { id: sid } } });
  mocks.start.mockResolvedValue(recovery);
  mocks.list.mockResolvedValue({ items: [recovery], next_cursor: null });
  mocks.own.mockResolvedValue({ setup: recovery.setup, intent });
  mocks.accept.mockResolvedValue(recovery.setup); mocks.provision.mockResolvedValue(recovery.setup); mocks.select.mockResolvedValue(undefined);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("gated customer onboarding recovery HTTP boundary", () => {
  it("requires the configured same origin for reads and writes", async () => {
    const missing = post(); missing.headers.delete("origin");
    expect((await customerOnboardingPOST(missing)).status).toBe(403);
    expect((await customerOnboardingPOST(post(intent, { origin: "https://other.invalid" }))).status).toBe(403);
    const crossRead = get(); crossRead.headers.set("sec-fetch-site", "cross-site");
    expect((await customerOnboardingGET(crossRead)).status).toBe(403);
    expect(mocks.getSession).not.toHaveBeenCalled();
  });
  it("stays unavailable by default and requires the actual exact allowlisted identity before reading a body", async () => {
    delete process.env.CUSTOMER_ONBOARDING_UI_ENABLED;
    const disabled = post();
    expect((await customerOnboardingPOST(disabled)).status).toBe(404);
    expect(disabled.bodyUsed).toBe(false);
    process.env.CUSTOMER_ONBOARDING_UI_ENABLED = "true";
    process.env.CUSTOMER_ONBOARDING_UI_ALLOWED_USERS = "*";
    expect((await customerOnboardingGET(get())).status).toBe(404);
    expect((await ownCustomerOnboardingGET(get(), setupId)).status).toBe(404);
    expect(mocks.start).not.toHaveBeenCalled(); expect(mocks.list).not.toHaveBeenCalled(); expect(mocks.own).not.toHaveBeenCalled();
  });
  it("rejects missing, expired and unavailable sessions without attempting a database write", async () => {
    mocks.getSession.mockResolvedValue(null);
    const unsigned = post();
    expect((await customerOnboardingPOST(unsigned)).status).toBe(401); expect(unsigned.bodyUsed).toBe(false);
    mocks.getSession.mockResolvedValue({ session: { id: sid, expiresAt: new Date(Date.now() - 1) }, user: { id: userId } });
    expect((await customerOnboardingGET(get())).status).toBe(401);
    mocks.getSession.mockRejectedValue(new Error("Synthetic auth failure"));
    const unavailable = await customerOnboardingPOST(post());
    expect(unavailable.status).toBe(503); expect(await unavailable.text()).not.toContain("Synthetic auth failure");
    expect(mocks.start).not.toHaveBeenCalled();
  });
  it("preserves the original intent and key, passes only the actual session and keeps replies private", async () => {
    const response = await customerOnboardingPOST(post());
    expect(response.status).toBe(200); expect(await response.json()).toEqual(recovery);
    expect(response.headers.get("cache-control")).toBe("no-store, private");
    expect(mocks.start).toHaveBeenCalledWith(mocks.pool, sid, intent, "original-key-123");
  });
  it("requires a matching actual session precondition for every new operation before body reads", async () => {
    const missing = post(); missing.headers.delete("x-bm-expected-session");
    expect((await customerOnboardingPOST(missing)).status).toBe(409); expect(missing.bodyUsed).toBe(false);
    const stalePost = post(intent, { "x-bm-expected-session": setupId });
    expect((await customerOnboardingPOST(stalePost)).status).toBe(409); expect(stalePost.bodyUsed).toBe(false);
    const staleRead = get(); staleRead.headers.set("x-bm-expected-session", setupId);
    expect((await customerOnboardingGET(staleRead)).status).toBe(409);
    expect((await ownCustomerOnboardingGET(staleRead, setupId)).status).toBe(409);
    expect(mocks.start).not.toHaveBeenCalled(); expect(mocks.list).not.toHaveBeenCalled(); expect(mocks.own).not.toHaveBeenCalled();
  });
  it("honors optional session preconditions on existing acceptance, provisioning and business selection without breaking legacy callers", async () => {
    for (const action of [acceptCustomerSetupPOST, customerProvisionPOST]) {
      const changed = post({}, { "x-bm-expected-session": setupId });
      expect((await action(changed, setupId)).status).toBe(409); expect(changed.bodyUsed).toBe(false);
      const legacy = post({}); legacy.headers.delete("x-bm-expected-session");
      expect((await action(legacy, setupId)).status).toBe(200);
    }
    const changed = post({ tenantId: setupId }, { "x-bm-expected-session": setupId });
    expect((await selectBusinessPOST(changed)).status).toBe(409); expect(changed.bodyUsed).toBe(false);
    const legacy = post({ tenantId: setupId }); legacy.headers.delete("x-bm-expected-session");
    expect((await selectBusinessPOST(legacy)).status).toBe(200);
    expect(mocks.accept).toHaveBeenCalledTimes(1); expect(mocks.provision).toHaveBeenCalledTimes(1); expect(mocks.select).toHaveBeenCalledTimes(1);
    expect(mocks.select).toHaveBeenCalledWith(mocks.pool, sid, setupId);
  });
  it("documents the required session precondition and exact typed receipt without weakening existing callers", () => {
    const contract = JSON.parse(readFileSync("docs/m0/contracts/openapi.json", "utf8"));
    for (const [path, method] of [["/platform/customer-onboarding", "get"], ["/platform/customer-onboarding", "post"], ["/me/customer-onboarding/{setupId}", "get"]]) {
      const operation = contract.paths[path as string][method as string];
      expect(operation["x-bm-authority"]).toEqual(["same-origin", "session"]);
      expect(operation.parameters).toEqual(expect.arrayContaining([expect.objectContaining({ name: "x-bm-expected-session", in: "header", required: true })]));
      expect(operation.responses["200"].content["application/json"].schema.$ref).toMatch(/CodeCustomerSetup(?:Recovery|Review)/u);
    }
    const start = contract.paths["/platform/customer-onboarding"].post;
    expect(start.parameters).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Idempotency-Key", schema: expect.objectContaining({ minLength: 8, maxLength: 200 }) })]));
    expect(start.requestBody.content["application/json"].schema).toMatchObject({ additionalProperties: false, required: expect.arrayContaining(["owner_email", "business_name", "legal_name", "location_name", "location_type", "timezone"]) });
    for (const path of ["/platform/customer-setups", "/session/tenant"]) {
      expect(contract.paths[path].post.parameters).toEqual(expect.arrayContaining([expect.objectContaining({ name: "x-bm-expected-session", required: false })]));
    }
  });
  it("bounds JSON, rejects smuggled authority and never dispatches malformed intent/key values", async () => {
    for (const body of [{ ...intent, tenant_id: setupId }, { ...intent, business_name: "x".repeat(9000) }, { ...intent, pnc_window_cutoff: 22 }, [], null]) {
      expect((await customerOnboardingPOST(post(body))).status).toBe(422);
    }
    expect((await customerOnboardingPOST(post(intent, { "idempotency-key": "short" }))).status).toBe(422);
    expect((await customerOnboardingPOST(post(intent, { "content-type": "text/plain" }))).status).toBe(415);
    expect(mocks.start).not.toHaveBeenCalled();
  });
  it("passes only a complete bounded cursor and rejects repeated, partial or unrelated query fields", async () => {
    const created = "2026-12-10T10:00:00.123456Z";
    expect((await customerOnboardingGET(get())).status).toBe(200);
    expect(mocks.list).toHaveBeenLastCalledWith(mocks.pool, sid, undefined);
    expect((await customerOnboardingGET(get(`?cursor_created_at=${created}&cursor_id=${setupId}`))).status).toBe(200);
    expect(mocks.list).toHaveBeenLastCalledWith(mocks.pool, sid, { created_at: created, id: setupId });
    mocks.list.mockClear();
    for (const query of ["?cursor_id=" + setupId, "?cursor_created_at=invalid&cursor_id=" + setupId,
      `?cursor_created_at=2026-02-30T10:00:00Z&cursor_id=${setupId}`, `?cursor_created_at=0000-01-01T10:00:00Z&cursor_id=${setupId}`,
      `?cursor_created_at=${created}&cursor_id=${setupId}&cursor_id=${setupId}`, "?owner_email=someone@example.invalid", "?limit=99999"]) {
      expect((await customerOnboardingGET(get(query))).status).toBe(422);
    }
    expect(mocks.list).not.toHaveBeenCalled();
  });
  it("uses an exact owner setup ID and leaves owner/operator authorization to the locked database functions", async () => {
    const response = await ownCustomerOnboardingGET(get(), setupId);
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ setup: recovery.setup, intent });
    expect(mocks.own).toHaveBeenCalledWith(mocks.pool, sid, setupId);
    expect((await ownCustomerOnboardingGET(get(), "invalid")).status).toBe(404);
    expect((await ownCustomerOnboardingGET(get("?owner_user_id=" + userId), setupId)).status).toBe(422);
    mocks.own.mockRejectedValue({ code: "BM404" });
    expect((await ownCustomerOnboardingGET(get(), setupId)).status).toBe(404);
  });
  it.each([["BM401", 401], ["BM404", 404], ["BM409", 409], ["23505", 409], ["BM422", 422], ["BM429", 429], ["unknown", 503]])(
    "sanitizes database %s as HTTP %s without declaring an unknown save refused", async (code, expected) => {
      mocks.start.mockRejectedValue({ code, message: "SECRET synthetic diagnostic", detail: "private source" });
      const response = await customerOnboardingPOST(post());
      expect(response.status).toBe(expected); expect(response.headers.get("cache-control")).toContain("no-store");
      const text = await response.text(); expect(text).not.toContain("SECRET"); expect(text).not.toContain("private source");
      if (expected === 503) expect(text).toContain("Keep the original request");
    }
  );
});
