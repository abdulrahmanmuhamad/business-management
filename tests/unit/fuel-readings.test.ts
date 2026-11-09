import { describe, expect, it } from "vitest";
import { closingAboveSupply, deliveryTotal, displayGallons, fillPercent, lastKnownAmount, microToApi, sales, summarize, toMicro } from "../../apps/web/lib/fuel-readings";

describe("gas readings table", () => {
  it("reads gallons exactly, with commas and up to six decimals", () => {
    expect(toMicro("1,234.5")).toBe(1_234_500_000n);
    expect(toMicro("0.000001")).toBe(1n);
    expect(toMicro("12.1234567")).toBeNull();
    expect(toMicro("-3")).toBeNull();
    expect(toMicro("")).toBeNull();
    expect(microToApi(1_234_500_000n)).toBe("1234.5");
    expect(microToApi(5_000_000n)).toBe("5");
    expect(displayGallons(1_234_567_890n)).toBe("1,234.57");
    expect(displayGallons(null)).toBe("—");
  });

  it("calculates sales as |closing − (opening + delivery)|", () => {
    const g = (v: string) => toMicro(v) ?? 0n;
    expect(sales(g("8000"), g("2000"), g("6500"))).toBe(g("3500"));
    expect(sales(g("8000"), 0n, g("8000"))).toBe(0n);
    expect(sales(null, g("2000"), g("6500"))).toBeNull();
    expect(sales(g("8000"), g("2000"), null)).toBeNull();
    // A closing above opening + delivery still shows the size of the gap, and is flagged.
    expect(sales(g("1000"), 0n, g("1200"))).toBe(g("200"));
    expect(closingAboveSupply(g("1000"), 0n, g("1200"))).toBe(true);
    expect(closingAboveSupply(g("1000"), g("300"), g("1200"))).toBe(false);
  });

  it("keeps only active readings and adds up the deliveries", () => {
    const readings = summarize([
      { id: "a", version: 1, kind: "opening", gallons: "8000", status: "active", author_id: "u", editable_until: "x" },
      { id: "b", version: 1, kind: "delivery", gallons: "1500.5", status: "active" },
      { id: "c", version: 2, kind: "delivery", gallons: "499.5", status: "active" },
      { id: "d", version: 1, kind: "delivery", gallons: "9999", status: "cancelled" },
      { id: "e", version: 1, kind: "closing", gallons: "7000", status: "active" }
    ]);
    expect(readings.opening?.id).toBe("a");
    expect(readings.deliveries.map((item) => item.id)).toEqual(["b", "c"]);
    expect(deliveryTotal(readings)).toBe(toMicro("2000"));
    expect(readings.sold).toBeNull();
  });

  it("shows how full the tank is from the last reading entered", () => {
    const g = (v: string) => toMicro(v) ?? 0n;
    expect(lastKnownAmount(g("8000"), g("2000"), g("6500"))).toBe(g("6500"));
    expect(lastKnownAmount(g("8000"), g("2000"), null)).toBe(g("10000"));
    expect(lastKnownAmount(null, 0n, null)).toBeNull();
    expect(fillPercent(g("6500"), g("10000"))).toBe(65);
    expect(fillPercent(g("12000"), g("10000"))).toBe(100);
    expect(fillPercent(g("6500"), null)).toBeNull();
  });
});
