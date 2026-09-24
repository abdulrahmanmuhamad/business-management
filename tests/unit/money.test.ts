import { describe, expect, it } from "vitest";
import { roundDecimalHalfAwayFromZero, roundDecimalHalfUp, roundMoney } from "@bm/domain";

describe("exact decimal money", () => {
  it.each([1.005, -1.005, Number("9007199254740993.01"), 1n, true, false,
    null, undefined, {}, [], ["1.005"], new String("1.005"), { toString: () => "1.005" }])(
    "rejects non-string runtime input %s at both public money boundaries", (value) => {
      const source = value as unknown as string;
      expect(() => roundDecimalHalfAwayFromZero(source, 2)).toThrow(TypeError);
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
    expect(() => roundDecimalHalfAwayFromZero(source, 2)).toThrow(TypeError);
  });
  it.each([
    ["10.004", "10.00"],
    ["10.005", "10.01"],
    ["10.006", "10.01"],
    ["-10.004", "-10.00"],
    ["-10.005", "-10.01"],
    ["-10.006", "-10.01"],
    ["999999999999999999999.995", "1000000000000000000000.00"],
    ["-999999999999999999999.995", "-1000000000000000000000.00"],
    ["0", "0.00"]
  ])("rounds %s to %s using half_away_from_zero_v1", (source, expected) => {
    expect(roundDecimalHalfAwayFromZero(source, 2)).toBe(expected);
    expect(roundDecimalHalfUp(source, 2)).toBe(expected);
    expect(roundMoney({ currency: "USD", source }, { USD: 2 }).amount).toBe(expected);
  });

  it("normalizes rounded zero without a negative sign", () => {
    expect(roundDecimalHalfAwayFromZero("-0.004", 2)).toBe("0.00");
    expect(roundDecimalHalfAwayFromZero("-0.000", 2)).toBe("0.00");
  });

  it("rounds only after exact aggregation", () => {
    const exactOperands = ["0.001", "0.001", "0.001", "0.001", "0.001"];
    const exactThousandths = exactOperands.reduce((sum, value) =>
      sum + BigInt(value.replace(".", "")), 0n);
    const aggregate = `0.${exactThousandths.toString().padStart(3, "0")}`;
    expect(aggregate).toBe("0.005");
    expect(exactOperands.map((value) => roundDecimalHalfAwayFromZero(value, 2))).toEqual([
      "0.00", "0.00", "0.00", "0.00", "0.00"
    ]);
    expect(roundDecimalHalfAwayFromZero(aggregate, 2)).toBe("0.01");
  });

  it("preserves the source and uses configured currency precision", () => {
    expect(roundMoney({ currency: "USD", source: "001.0050" }, { USD: 2 })).toEqual({
      currency: "USD",
      source: "001.0050",
      amount: "1.01",
      precision: 2,
      rounding: "half_away_from_zero_v1"
    });
  });

  it("requires a configured currency precision", () => {
    expect(() => roundMoney({ currency: "EUR", source: "1.00" }, { USD: 2 })).toThrow(
      "No precision configured"
    );
  });
});
