import { describe, expect, it } from "vitest";
import { roundDecimalHalfUp, roundMoney } from "@bm/domain";

describe("exact decimal money", () => {
  it.each([1.005, -1.005, Number("9007199254740993.01"), 1n, true, false,
    null, undefined, {}, [], ["1.005"], new String("1.005"), { toString: () => "1.005" }])(
    "rejects non-string runtime input %s at both public money boundaries", (value) => {
      const source = value as unknown as string;
      expect(() => roundDecimalHalfUp(source, 2)).toThrow(TypeError);
      expect(() => roundMoney({ currency: "USD", source }, { USD: 2 })).toThrow(TypeError);
    }
  );

  it("keeps a decimal string above the safe integer limit exact", () => {
    const source = "9007199254740993.01";
    const result = roundMoney({ currency: "USD", source }, { USD: 2 });
    expect(result.amount).toBe(source);
    expect(result.source).toBe(source);
    expect(typeof result.source).toBe("string");
  });

  it("returns only the source value that was actually validated", () => {
    let reads = 0;
    const input = { currency: "USD", get source() { reads += 1; return reads === 1 ? "1.005" : 1.005 as unknown as string; } };
    expect(roundMoney(input, { USD: 2 })).toMatchObject({ source: "1.005", amount: "1.01" });
    expect(reads).toBe(1);
  });

  it.each(["", "1e3", "NaN", "Infinity", " 1.00", "1,000.00"])("rejects malformed decimal %s", (source) => {
    expect(() => roundDecimalHalfUp(source, 2)).toThrow(TypeError);
  });
  it.each([
    ["1.004", "1.00"],
    ["1.005", "1.01"],
    ["-1.004", "-1.00"],
    ["-1.005", "-1.01"],
    ["999999999999999999999.995", "1000000000000000000000.00"],
    ["0", "0.00"]
  ])("rounds %s to %s using ROUND_HALF_UP", (source, expected) => {
    expect(roundDecimalHalfUp(source, 2)).toBe(expected);
    expect(roundMoney({ currency: "USD", source }, { USD: 2 }).amount).toBe(expected);
  });

  it("preserves the source and uses configured currency precision", () => {
    expect(roundMoney({ currency: "USD", source: "001.0050" }, { USD: 2 })).toEqual({
      currency: "USD",
      source: "001.0050",
      amount: "1.01",
      precision: 2,
      rounding: "ROUND_HALF_UP"
    });
  });

  it("requires a configured currency precision", () => {
    expect(() => roundMoney({ currency: "EUR", source: "1.00" }, { USD: 2 })).toThrow(
      "No precision configured"
    );
  });
});
