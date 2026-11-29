import { describe, expect, it } from "vitest";
import { payAddsUp } from "../../apps/web/app/pay/my-pay";

// Post-#227 audit F16: My Pay's lines (base days, overtime extra, rounding) add up to the total exactly.
describe("My Pay adds up", () => {
  it("56 hours at $15: $840 of days plus $120 overtime is $960", () => {
    expect(payAddsUp("96000", ["12000", "12000", "12000", "12000", "12000", "12000", "12000"], "12000")).toEqual({ premium: 12000n, rounding: 0n });
  });
  it("shows a rounding cent when the rounded days and premium differ from the rounded total", () => {
    const days = ["3333", "3333", "3333"], total = "10001";
    const { premium, rounding } = payAddsUp(total, days, "0");
    expect(premium + rounding + days.reduce((sum, d) => sum + BigInt(d), 0n)).toBe(10001n);
    expect(rounding).toBe(2n);
  });
  it("no overtime: nothing extra", () => {
    expect(payAddsUp("4800", ["1600", "1600", "1600"], "0")).toEqual({ premium: 0n, rounding: 0n });
  });
  it("an older answer without the premium shows everything over the days as the overtime extra", () => {
    expect(payAddsUp("96000", ["84000"], undefined)).toEqual({ premium: 12000n, rounding: 0n });
  });
});
