import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ getSession: vi.fn(), start: vi.fn(), accept: vi.fn(), provision: vi.fn(), transition: vi.fn() }));
vi.mock("../../apps/web/lib/auth", () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock("../../apps/web/lib/server-context", () => ({ policyPool: () => ({}) }));
vi.mock("@bm/database", () => ({
  startCustomerSetup: mocks.start, acceptCustomerSetup: mocks.accept, provisionCustomerSetup: mocks.provision,
  transitionCustomerLifecycle: mocks.transition, readCustomerLifecycle: vi.fn(), readCustomerSetup: vi.fn(), readOwnCustomerSetups: vi.fn(),
  databaseErrorCode: (error: { code?: string }) => error?.code ?? "UNKNOWN"
}));
import { acceptCustomerSetupPOST, customerLifecyclePOST, customerProvisionPOST, customerSetupsPOST } from "../../apps/web/lib/customer-routes";
import { readFileSync } from "node:fs";

const sid = "10000000-0000-4000-8000-000000000001", setupId = "20000000-0000-4000-8000-000000000002";
const intent = { owner_email: "owner@example.test", business_name: "Synthetic customer", legal_name: "Synthetic LLC", location_name: "Synthetic store", location_type: "gas_station", timezone: "America/New_York" };
function request(body: unknown, extra: Record<string, string> = {}) {
  return new Request("http://localhost:3100/api/v1/platform/customer-setups", { method: "POST", headers: {
    origin: "http://localhost:3100", "content-type": "application/json", "idempotency-key": "synthetic-key-123", ...extra
  }, body: JSON.stringify(body) });
}
beforeEach(() => {
  vi.clearAllMocks(); process.env.BETTER_AUTH_URL = "http://localhost:3100";
  mocks.getSession.mockResolvedValue({ session: { id: sid, expiresAt: new Date(Date.now() + 60000) } });
  mocks.start.mockResolvedValue({ id: setupId, state: "awaiting_owner_verification" });
});

describe("customer control-plane API boundary", () => {
  it("keeps same-origin CSRF protection, including absent Origin and purported mobile callers", async () => {
    const missing = request(intent); missing.headers.delete("origin"); missing.headers.set("x-mobile", "true");
    expect((await customerSetupsPOST(missing)).status).toBe(403);
    expect((await customerSetupsPOST(request(intent, { origin: "https://other.example" }))).status).toBe(403);
    expect(mocks.start).not.toHaveBeenCalled();
  });
  it("resolves sign-in before reading a caller's body and bounds small setup requests", async () => {
    mocks.getSession.mockResolvedValue(null);
    const unauthenticated = request(intent);
    expect((await customerSetupsPOST(unauthenticated)).status).toBe(401);
    expect(unauthenticated.bodyUsed).toBe(false);
    mocks.getSession.mockResolvedValue({ session: { id: sid, expiresAt: new Date(Date.now() + 60000) } });
    expect((await customerSetupsPOST(request({ ...intent, business_name: "x".repeat(9000) }))).status).toBe(422);
    expect((await customerSetupsPOST(request({ ...intent, tenant_id: "caller-invented" }))).status).toBe(422);
    expect(mocks.start).not.toHaveBeenCalled();
  });
  it("passes only the actual session and immutable intent/key to the database authority", async () => {
    const response = await customerSetupsPOST(request(intent));
    expect(response.status).toBe(201);
    expect(mocks.start).toHaveBeenCalledWith({}, sid, intent, "synthetic-key-123");
    mocks.start.mockRejectedValue({ code: "BM404" });
    expect((await customerSetupsPOST(request(intent))).status).toBe(404);
  });
  it("acceptance and provision cannot smuggle another intent into an existing setup identity", async () => {
    expect((await acceptCustomerSetupPOST(request({ owner_email: "different@example.test" }), setupId)).status).toBe(422);
    expect((await customerProvisionPOST(request({ location_name: "Different" }), setupId)).status).toBe(422);
    expect(mocks.accept).not.toHaveBeenCalled(); expect(mocks.provision).not.toHaveBeenCalled();
  });
  it("rejects malformed lifecycle dates and keeps the route's exact key bounds in its generated contract", async () => {
    expect((await customerLifecyclePOST(request({ state: "suspended", effective_at: "infinity", expected_version: 1, reason: "test" }), setupId)).status).toBe(422);
    expect((await customerSetupsPOST(request(intent, { "idempotency-key": "short" }))).status).toBe(422);
    expect(mocks.transition).not.toHaveBeenCalled();
    const contract = JSON.parse(readFileSync("docs/m0/contracts/openapi.json", "utf8"));
    const operation = contract.paths["/platform/customer-setups"].post;
    expect(operation.parameters.find((p: { name: string }) => p.name === "Idempotency-Key").schema).toMatchObject({ minLength: 8, maxLength: 200 });
    expect(operation.security).toBeUndefined(); // inherits the document's required Session scheme
    expect(operation.requestBody.content["application/json"].schema.required).toEqual(expect.arrayContaining(Object.keys(intent)));
  });
});
