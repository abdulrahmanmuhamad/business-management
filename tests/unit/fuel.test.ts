import { describe, expect, it } from "vitest";
import { calculateFuel, canonicalFuelQuantity, fuelQuantityUnits } from "@bm/domain";

const oracle = { opening: "8500", deliveries: ["3000", "2000"], sold: "4200",
  measuredClosing: "9250", deliveryCoverage: "confirmed" as const };

describe("BM-020 exact Fuel arithmetic", () => {
  it("calculates AT-18 with exact decimal strings", () => {
    expect(calculateFuel(oracle)).toEqual({ delivery_total: "5000", expected_closing: "9300",
      over_short: "-50", status: "complete" });
  });
  it("preserves missing versus explicit zero", () => {
    expect(calculateFuel({ ...oracle, measuredClosing: null }).over_short).toBeNull();
    expect(calculateFuel({ ...oracle, measuredClosing: null }).status).toBe("incomplete");
    expect(calculateFuel({ opening: "0", deliveries: [], sold: "0", measuredClosing: "0",
      deliveryCoverage: "confirmed" })).toEqual({ delivery_total: "0", expected_closing: "0",
      over_short: "0", status: "complete" });
  });
  it.each(["stale", "unconfirmed"] as const)("requires current %s delivery coverage", (deliveryCoverage) => {
    expect(calculateFuel({ ...oracle, deliveryCoverage }).status).toBe("incomplete");
    expect(calculateFuel({ ...oracle, deliveryCoverage }).expected_closing).toBeNull();
  });
  it("round trips beyond the Number safe integer range and at the database bound", () => {
    expect(canonicalFuelQuantity("9007199254740993.000001")).toBe("9007199254740993.000001");
    expect(canonicalFuelQuantity("999999999999999999.999999")).toBe("999999999999999999.999999");
    expect(canonicalFuelQuantity("10.100000")).toBe("10.1");
    expect(fuelQuantityUnits("0.000001")).toBe(1n);
  });
  it.each(["1e3", "+1", "-1", "-0", "00", "01.2", ".5", "1.", "1.0000001", "NaN", "Infinity",
    "1000000000000000000", " 1", "1 ", "1,000", "--1"])("rejects %s", (value) => {
    expect(() => canonicalFuelQuantity(value)).toThrow(TypeError);
  });
});
