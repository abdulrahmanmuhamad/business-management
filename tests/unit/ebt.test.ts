import { describe, expect, it } from "vitest";
import { ebtMinorUnits, parseEbtCommand } from "../../apps/web/lib/ebt-api";

describe("BM-021 strict exact EBT commands", () => {
  it("accepts explicit zero and exact large money without rounding", () => {
    expect(ebtMinorUnits("0.00", 2)).toBe("0");
    expect(ebtMinorUnits("100.00", 2)).toBe("10000");
    expect(ebtMinorUnits("9007199254740993.01", 2)).toBe("900719925474099301");
    expect(ebtMinorUnits("92233720368547758.07", 2)).toBe("9223372036854775807");
    expect(ebtMinorUnits("92233720368547758.08", 2)).toBeNull();
  });
  it.each(["-0", "-1", "01", "1e3", "1.001", "NaN", ".1"])("rejects malformed input %s", value => {
    expect(ebtMinorUnits(value, 2)).toBeNull();
  });
  it("rejects actor substitution and unknown or cross-action fields", () => {
    const payload = { expected_version: 1, amount: {currency:"USD", minor_units:"0"}, reason:"Correct entry" };
    expect(parseEbtCommand(payload, "correct")).toEqual(payload);
    expect(parseEbtCommand({...payload, author_id:"forged"}, "correct")).toBeNull();
    expect(parseEbtCommand({...payload, amount:{currency:"USD",minor_units:0}}, "correct")).toBeNull();
    expect(parseEbtCommand(payload, "cancel")).toBeNull();
    expect(parseEbtCommand({...payload, reason:" "}, "correct")).toBeNull();
  });
});

describe("Phase 4 EBT amounts typed with $ and commas", () => {
  it("accepts a dollar sign and thousands commas", () => {
    expect(ebtMinorUnits("$1,250.00", 2)).toBe("125000");
    expect(ebtMinorUnits("1,250.5", 2)).toBe("125050");
    expect(ebtMinorUnits("12,50", 2)).toBeNull();
  });
});
