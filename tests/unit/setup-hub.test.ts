import { describe, expect, it } from "vitest";
import { businessDayExample, pncWindowExample } from "../../apps/web/app/setup/setup-hub";

// FX-09: worked examples for the business day and the PNC report window, which are independent clocks.
describe("setup examples", () => {
  it("explains a midnight and a 4 AM business day", () => {
    expect(businessDayExample("00:00:00")).toMatch(/midnight to midnight/u);
    expect(businessDayExample("04:00:00")).toBe("The business day starts at 4:00 AM: a sale at 12:30 AM on Tuesday counts for Monday; one at 4:00 AM on Tuesday counts for Tuesday.");
  });
  it("describes the half-open PNC window in local time, separate from the business day", () => {
    const text = pncWindowExample("22:00:00", "America/New_York");
    expect(text).toMatch(/10:00 PM on one day up to \(not including\) 10:00 PM the next day, America\/New_York/u);
    expect(text).toMatch(/does not change which business day/u);
    expect(text).toMatch(/report total − recorded PNC drops/u);
  });
});
