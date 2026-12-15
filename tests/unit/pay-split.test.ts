import { describe, expect, it } from "vitest";
import { splitEarliestFirst, todayIn } from "../../apps/web/app/pay/pay-format";

// Owner, 15 Dec 2026: a payment for chosen dates pays the earliest pay period first.
describe("pay for chosen dates", () => {
  const parts = [{ due_minor: "24000" }, { due_minor: "24000" }];
  it("fills the earliest period first", () => {
    expect(splitEarliestFirst(parts, 30000n)).toEqual([24000n, 6000n]);
    expect(splitEarliestFirst(parts, 10000n)).toEqual([10000n, 0n]);
    expect(splitEarliestFirst(parts, 48000n)).toEqual([24000n, 24000n]);
  });
  it("skips a period with nothing due", () => {
    expect(splitEarliestFirst([{ due_minor: "0" }, { due_minor: "500" }], 300n)).toEqual([0n, 300n]);
  });
  it("gives today's date in the location's time zone", () => {
    expect(todayIn("America/New_York", Date.parse("2026-12-15T03:00:00Z"))).toBe("2026-12-14");
    expect(todayIn("UTC", Date.parse("2026-12-15T03:00:00Z"))).toBe("2026-12-15");
  });
});
