import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  pool: { synthetic: true }, context: vi.fn(), policy: vi.fn(), receive: vi.fn()
}));
vi.mock("@bm/database", () => ({
  registerDeviceContext: state.context, readRegisterIntakePolicy: state.policy, receiveRegisterDocuments: state.receive,
  databaseErrorCode: (error: { code?: string }) => error?.code ?? "UNKNOWN",
  databaseErrorConstraint: (error: { constraint?: string }) => error?.constraint
}));
vi.mock("../../apps/web/lib/server-context", () => ({ policyPool: () => state.pool, authenticatedContext: vi.fn() }));
vi.mock("../../apps/web/lib/pos-api", () => ({
  posJsonRequest: (request: Request) => request.headers.get("content-type") === "application/json",
  readPosJson: (request: Request) => request.json()
}));
vi.mock("../../apps/web/lib/quickbooks", () => ({ appOrigin: () => "https://synthetic.invalid" }));
import { connectorDocumentsRoute } from "../../apps/web/lib/register-routes";
import { newDeviceToken, sha256Hex } from "../../apps/web/lib/register";

const valid = '<NAXML-POSJournal version="3.4"><JournalReport><NoSaleEvent><RegisterID>1</RegisterID><EventSequenceID>1</EventSequenceID><ReceiptDate>2026-12-10</ReceiptDate><ReceiptTime>12:00:00</ReceiptTime><TransactionSummary><TransactionTotalGrandAmount>0</TransactionTotalGrandAmount><TransactionTotalTaxNetAmount>0</TransactionTotalTaxNetAmount></TransactionSummary></NoSaleEvent></JournalReport></NAXML-POSJournal>';
const reply = { state: "on", accepted: ["a.xml"], added: 1, duplicates: 0 };
function request(body: unknown = { documents: [{ key: "a.xml", content: valid }] }, token = newDeviceToken()) {
  return { token, request: new Request("http://localhost/api/connector/documents", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) }) };
}
beforeEach(() => {
  vi.clearAllMocks();
  state.context.mockResolvedValue({ system: "gilbarco_passport", state: "on" });
  state.policy.mockResolvedValue(false);
  state.receive.mockResolvedValue(reply);
});

describe("server-selected register intake profile wiring (synthetic route boundary)", () => {
  it("keeps legacy parsing and the unchanged response only for a never-designated connection", async () => {
    const input = request();
    const response = await connectorDocumentsRoute(input.request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(reply);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(state.context).toHaveBeenCalledWith(state.pool, sha256Hex(input.token));
    expect(state.policy).toHaveBeenCalledWith(state.pool, sha256Hex(input.token));
    const docs = state.receive.mock.calls[0]?.[2];
    expect(docs[0]).not.toHaveProperty("validation_profile");
    expect(docs[0]).toMatchObject({ key: "a.xml", problem: null, transactions: [{ kind: "no_sale", total_minor: 0 }] });
    expect(state.context.mock.invocationCallOrder[0]).toBeLessThan(state.policy.mock.invocationCallOrder[0] as number);
  });

  it("adds only the internal strict marker when the server requires strict parsing", async () => {
    state.policy.mockResolvedValue(true);
    const input = request();
    const response = await connectorDocumentsRoute(input.request);
    expect(await response.json()).toEqual(reply);
    expect(state.receive).toHaveBeenCalledWith(state.pool, sha256Hex(input.token), [{
      key: "a.xml", hash: sha256Hex(valid), validation_profile: "strict-v1", problem: null,
      transactions: [{ source_key: "r1:1:2026-12-10:no_sale", occurred_local: "2026-12-10T12:00:00", kind: "no_sale", register_id: "1", cashier_id: null, total_minor: 0, tax_minor: 0, lines: [], tenders: [] }]
    }]);
  });

  it("sends no partial financial facts to SQL for an incomplete strict document", async () => {
    state.policy.mockResolvedValue(true);
    const broken = valid.replace('<TransactionTotalTaxNetAmount>0</TransactionTotalTaxNetAmount>', '');
    await connectorDocumentsRoute(request({ documents: [{ key: "a.xml", content: broken }] }).request);
    expect(state.receive.mock.calls[0]?.[2]).toEqual([{ key: "a.xml", hash: sha256Hex(broken), validation_profile: "strict-v1", problem: expect.stringMatching(/^strict-v1:/u), transactions: [] }]);
  });

  it("keeps a previously quarantined raw file strict on retry after kill/disable", async () => {
    // The real-PG companion proves this boolean stays true for a durable designation
    // after its enabled flag or global gate turns off. The route must preserve it.
    state.policy.mockResolvedValue(true);
    let enabled = true;
    const held = { state: "on", accepted: [], added: 0, duplicates: 0 };
    state.receive.mockImplementation(async (_pool, _hash, docs: { problem: string | null }[]) =>
      enabled && docs.every((doc) => doc.problem === null) ? reply : held);
    const broken = valid.replace('<TransactionTotalTaxNetAmount>0</TransactionTotalTaxNetAmount>', '');
    const raw = { documents: [{ key: "a.xml", content: broken }] }, token = newDeviceToken();
    expect(await (await connectorDocumentsRoute(request(raw, token).request)).json()).toEqual(held);
    enabled = false;
    expect(await (await connectorDocumentsRoute(request(raw, token).request)).json()).toEqual(held);
    expect(state.policy).toHaveBeenCalledTimes(2);
    const [first, second] = state.receive.mock.calls.map((call) => call[2]);
    expect(second).toEqual(first);
    expect(second).toEqual([{ key: "a.xml", hash: sha256Hex(broken), validation_profile: "strict-v1", problem: expect.stringMatching(/^strict-v1:/u), transactions: [] }]);
    // Even valid raw data remains tagged for SQL to hold when the gate is killed.
    expect(await (await connectorDocumentsRoute(request(undefined, token).request)).json()).toEqual(held);
    expect(state.receive.mock.calls[2]?.[2][0]).toMatchObject({ validation_profile: "strict-v1", problem: null });
  });

  it("does not grant intake authority from the body and stops before policy lookup for invalid or revoked devices", async () => {
    const forged = request({ documents: [{ key: "a.xml", content: valid }], strict: true, validation_profile: "strict-v1" });
    expect((await connectorDocumentsRoute(forged.request)).status).toBe(400);
    expect(state.context).not.toHaveBeenCalled(); expect(state.policy).not.toHaveBeenCalled();
    const missing = request(); missing.request.headers.delete("authorization");
    expect((await connectorDocumentsRoute(missing.request)).status).toBe(401);
    state.context.mockRejectedValue({ constraint: "register_device" });
    expect((await connectorDocumentsRoute(request().request)).status).toBe(401);
    expect(state.policy).not.toHaveBeenCalled(); expect(state.receive).not.toHaveBeenCalled();
  });

  it("does not parse or post paused connections and fails closed if the policy cannot be read", async () => {
    state.context.mockResolvedValue({ system: "gilbarco_passport", state: "paused" });
    const paused = await connectorDocumentsRoute(request().request);
    expect(await paused.json()).toEqual({ state: "paused", accepted: [], added: 0, duplicates: 0 });
    expect(state.policy).not.toHaveBeenCalled(); expect(state.receive).not.toHaveBeenCalled();
    state.context.mockResolvedValue({ system: "gilbarco_passport", state: "on" });
    state.policy.mockRejectedValue(new Error("Synthetic policy outage"));
    expect((await connectorDocumentsRoute(request().request)).status).toBe(503);
    expect(state.receive).not.toHaveBeenCalled();
  });
});
