import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const current = vi.hoisted(() => ({
  actorUserId: "10000000-0000-4000-8000-000000000001",
  tenantId: "10000000-0000-4000-8000-000000000002",
  sessionId: "10000000-0000-4000-8000-000000000003"
}));
const createPayoutApplication = vi.hoisted(() => vi.fn());
const policyPool = vi.hoisted(() => vi.fn(() => ({ mocked: true })));

vi.mock("../../apps/web/lib/server-context.js", () => ({
  authenticatedContext: vi.fn(async () => ({
    session: {
      user: { id: current.actorUserId },
      session: { id: current.sessionId }
    },
    policy: { tenantId: current.tenantId, grants: [],
      locations: [{ locationId: "10000000-0000-4000-8000-000000000004", name: "Synthetic", role: "primary_owner" }] }
  })),
  policyPool
}));

vi.mock("../../apps/web/lib/operations.js", () => ({
  createPayoutApplication,
  listPayoutsApplication: vi.fn(),
  operationsSession: (value: { readonly session: { readonly session: { readonly id: string } } }) => ({
    sessionId: value.session.session.id
  })
}));

import { POST } from "../../apps/web/app/api/v1/locations/[locationId]/payouts/route.js";

const locationId = "10000000-0000-4000-8000-000000000004";

function request(minorUnits: unknown, key = randomUUID()): Request {
  const origin = new URL(process.env.BETTER_AUTH_URL ?? "http://localhost:3100").origin;
  return new Request(`http://localhost:3100/api/v1/locations/${locationId}/payouts`, {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      "idempotency-key": key
    },
    body: JSON.stringify({
      occurred_at: "2026-09-20T12:00:00.000Z",
      shift_assignment_id: null,
      method: "Cash",
      purpose: "Owner Expense",
      amount: { currency: "USD", minor_units: minorUnits }
    })
  });
}

describe("BM-013 payout route pre-database validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BETTER_AUTH_URL = "http://localhost:3100";
    current.actorUserId = randomUUID();
    current.sessionId = randomUUID();
    current.tenantId = randomUUID();
    createPayoutApplication.mockResolvedValue({ id: randomUUID(), projection: "authorized" });
  });

  it("HTTP-MONEY-01 accepts signed-bigint ceiling and preserves it as text into Foundation", async () => {
    const response = await POST(request("9223372036854775807"), {
      params: Promise.resolve({ locationId })
    });
    expect(response.status).toBe(201);
    expect(policyPool).toHaveBeenCalledOnce();
    expect(createPayoutApplication).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      body: expect.objectContaining({ amount: { currency: "USD", minorUnits: "9223372036854775807" } })
    }));
  });

  it.each([
    "9223372036854775808", "0", "-1", "+1", "01", "1.0", "1e3", " 1", "1 ", "", "NaN"
  ])("HTTP-MONEY-02 rejects %j before database/Foundation access", async (minorUnits) => {
    const response = await POST(request(minorUnits), { params: Promise.resolve({ locationId }) });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "INVALID_FIELDS" });
    expect(policyPool).not.toHaveBeenCalled();
    expect(createPayoutApplication).not.toHaveBeenCalled();
  });

  it("HTTP-CONTROL-03 rejects every ASCII control-character class at transport or route boundary", async () => {
    for (let codePoint = 0; codePoint <= 0x1f; codePoint += 1) {
      current.actorUserId = randomUUID();
      current.sessionId = randomUUID();
      let invalidRequest: Request;
      try {
        invalidRequest = request("1", `valid-prefix${String.fromCharCode(codePoint)}suffix`);
      } catch (error) {
        expect(error, `U+${codePoint.toString(16).padStart(4, "0")} transport rejection`).toBeInstanceOf(TypeError);
        continue;
      }
      const response = await POST(invalidRequest, {
        params: Promise.resolve({ locationId })
      });
      expect(response.status, `U+${codePoint.toString(16).padStart(4, "0")}`).toBe(400);
      expect(await response.json()).toMatchObject({ code: "INVALID_REQUEST" });
    }
    current.actorUserId = randomUUID();
    current.sessionId = randomUUID();
    const deleteResponse = await POST(request("1", `valid-prefix${String.fromCharCode(0x7f)}suffix`), {
      params: Promise.resolve({ locationId })
    });
    expect(deleteResponse.status).toBe(400);
    expect(await deleteResponse.json()).toMatchObject({ code: "INVALID_REQUEST" });
    expect(policyPool).not.toHaveBeenCalled();
    expect(createPayoutApplication).not.toHaveBeenCalled();
  });
});
