import { describe, expect, it } from "vitest";
import { countdownText } from "../../apps/web/lib/shift-countdown";

describe("shift-only countdown text (D-44)", () => {
  it("shows hours and minutes when an hour or more is left", () => {
    expect(countdownText(3_600_000)).toBe("1h 00m");
    expect(countdownText(2 * 3_600_000 + 5 * 60_000 + 30_000)).toBe("2h 05m");
  });
  it("shows minutes and seconds under an hour, rounding up to the next second", () => {
    expect(countdownText(4 * 60_000 + 9_000)).toBe("4m 09s");
    expect(countdownText(59 * 60_000 + 59_500)).toBe("1h 00m");
    expect(countdownText(1)).toBe("0m 01s");
  });
  it("never goes negative", () => {
    expect(countdownText(0)).toBe("0m 00s");
    expect(countdownText(-5000)).toBe("0m 00s");
  });
});
