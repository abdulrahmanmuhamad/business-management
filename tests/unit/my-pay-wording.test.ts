import { describe, expect, it } from "vitest";
import { checkedText, paidSoFar, paydayText } from "../../apps/web/app/pay/my-pay";
import { scheduleText } from "../../apps/web/app/pay/pay-format";

// UX-01 / FX-01: a pay period's heading names its payday; it never claims a payment happened.
describe("My pay wording", () => {
  it("names the payday rather than saying the period was paid", () => {
    expect(paydayText("2026-12-04")).toBe("Payday Fri, Dec 4");
    expect(paydayText("2026-12-04").toLowerCase()).not.toMatch(/\bpaid\b/u);
  });
  it("never shows Paid $0.00: nothing recorded reads as Nothing yet", () => {
    expect(paidSoFar("0")).toEqual({ label: "Paid so far", value: "Nothing yet" });
    expect(paidSoFar("5000")).toEqual({ label: "Paid so far", value: "$50.00" });
  });
  it("describes the pay schedule by its payday", () => {
    expect(scheduleText({ frequency: "weekly", pay_weekday: 5 })).toBe("Weekly, payday Friday");
    expect(scheduleText({ frequency: "biweekly", pay_weekday: 1 })).toBe("Every 2 weeks, payday Monday");
  });
  it("says how old the last successful check is", () => {
    expect(checkedText(0, 1_000)).toBe("not yet");
    expect(checkedText(1_000, 31_000)).toBe("less than a minute ago");
    expect(checkedText(0 + 1, 1 + 5 * 60_000)).toBe("5 minutes ago");
  });
});
