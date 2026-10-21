import { describe, expect, it } from "vitest";
import { posMoneyMinorUnits } from "../../apps/web/app/pos/pos-money.js";
import { moneyMinorUnits } from "../../apps/web/app/module-client-utils.js";

describe("BM-024B R2 POS nonnegative amounts", () => {
  it("accepts explicit zero and preserves exact cents, grammar and the existing form limit", () => {
    for (const value of ["0", "0.0", "0.00", " 0.00 ", "0."]) expect(posMoneyMinorUnits(value)).toBe("0");
    expect(posMoneyMinorUnits("100.01")).toBe("10001");
    expect(posMoneyMinorUnits("0.01")).toBe("1");
    expect(posMoneyMinorUnits("90071992547409.93")).toBe("9007199254740993");
    expect(posMoneyMinorUnits("9999999999999999.99")).toBe("999999999999999999");
  });
  it("rejects missing, negative, malformed and above-form-limit values without defaulting", () => {
    for (const value of ["", " ", "-0", "-0.01", "+1", "00.00", ".01", "1.001", "1e2", "NaN", "Infinity", "1,000.00", "abc", "10000000000000000.00"]) {
      expect(posMoneyMinorUnits(value), value).toBeNull();
    }
  });
  it("leaves all shared positive-only callers unchanged", () => {
    for (const value of ["0", "0.00", " 0.0 "]) expect(moneyMinorUnits(value)).toBeNull();
    for (const value of ["100.01", "0.01", "9999999999999999.99", "-1", "", "1e2"]) {
      expect(posMoneyMinorUnits(value)).toBe(moneyMinorUnits(value));
    }
  });
});
