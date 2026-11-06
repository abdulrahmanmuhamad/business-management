import { afterEach, describe, expect, it, vi } from "vitest";
import { apiSend, displayMoney, dollarsToMinorUnits, groupThousands, minorUnitsToDollars, moneyMinorUnits } from "../../apps/web/app/module-client-utils";

describe("module client utilities", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("formats and parses exact two-decimal money without floating point", () => {
    expect(moneyMinorUnits("123.45")).toBe("12345");
    expect(moneyMinorUnits("0.01")).toBe("1");
    expect(moneyMinorUnits("0.00")).toBeNull();
    expect(displayMoney({ currency: "USD", minor_units: "12345" })).toBe("USD 123.45");
  });

  it("reuses the same command key after an uncertain transport failure", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError("connection closed"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "saved" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "saved-again" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const body = { amount: { currency: "USD", minor_units: "100" } };

    await expect(apiSend("/api/example", "POST", body, "first-key")).rejects.toThrow("connection closed");
    await expect(apiSend("/api/example", "POST", body, "second-key")).resolves.toEqual({ id: "saved" });
    await expect(apiSend("/api/example", "POST", body, "third-key")).resolves.toEqual({ id: "saved-again" });

    const requestKey = (call: number) => (fetchMock.mock.calls[call]?.[1] as RequestInit).headers as Record<string, string>;
    expect(requestKey(0)["idempotency-key"]).toBe("first-key");
    expect(requestKey(1)["idempotency-key"]).toBe("first-key");
    expect(requestKey(2)["idempotency-key"]).toBe("third-key");
  });
});

describe("Phase 4 dollars on screen", () => {
  it("groups thousands without losing precision", () => {
    expect(groupThousands("27670116110564327421")).toBe("27,670,116,110,564,327,421");
    expect(displayMoney({ currency: "USD", minor_units: "123456789" })).toBe("USD 1,234,567.89");
    expect(displayMoney({ currency: "USD", minor_units: "-100051" })).toBe("-USD 1,000.51");
    expect(displayMoney({ currency: "USD", minor_units: "1234" })).toBe("USD 12.34");
  });
  it("reads dollars typed by a person, including zero and negatives", () => {
    expect(dollarsToMinorUnits("$1,234.5")).toBe("123450");
    expect(dollarsToMinorUnits("0")).toBe("0");
    expect(dollarsToMinorUnits("0.00")).toBe("0");
    expect(dollarsToMinorUnits("-$20")).toBe("-2000");
    expect(dollarsToMinorUnits("92233720368547758.07")).toBe("9223372036854775807");
    expect(dollarsToMinorUnits("12.345")).toBeNull();
    expect(dollarsToMinorUnits("abc")).toBeNull();
  });
  it("shows stored cents as dollars in an input", () => {
    expect(minorUnitsToDollars("9223372036854775807")).toBe("92233720368547758.07");
    expect(minorUnitsToDollars("5")).toBe("0.05");
    expect(minorUnitsToDollars("-2000")).toBe("-20.00");
  });
});

describe("Phase 4 amounts typed with $ and commas", () => {
  it("accepts a dollar sign and thousands commas", () => {
    expect(moneyMinorUnits("$1,250.00")).toBe("125000");
    expect(moneyMinorUnits("1,250")).toBe("125000");
    expect(moneyMinorUnits("12,50")).toBeNull();
  });
});
