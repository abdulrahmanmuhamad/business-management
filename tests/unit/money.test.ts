import { describe, expect, it } from "vitest";
import { roundDecimalHalfUp, roundMoney } from "@bm/domain";

describe("exact decimal money", () => {
  it.each([
    ["1.004", "1.00"],
    ["1.005", "1.01"],
    ["-1.004", "-1.00"],
    ["-1.005", "-1.01"],
    ["999999999999999999999.995", "1000000000000000000000.00"],
    ["0", "0.00"]
  ])("rounds %s to %s using ROUND_HALF_UP", (source, expected) => {
    expect(roundDecimalHalfUp(source, 2)).toBe(expected);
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

