import { describe, expect, it } from "vitest";
import { dailyDate, dailyModule } from "../../apps/web/lib/daily-context";
import { displayMoney } from "../../apps/web/app/module-client-utils";

describe("Daily Operations URL and exact display", () => {
  it("rejects invalid dates without moving the location's authoritative default", () => {
    for (const value of [undefined, ["2026-10-20"], "2026-02-30", "2026-13-01", "", "2026-1-01"])
      expect(dailyDate(value, "2026-10-20")).toBe("2026-10-20");
    expect(dailyDate("2024-02-29", "2026-10-20")).toBe("2024-02-29");
    expect(dailyModule("pnc")).toBe("pnc");
    expect(dailyModule("payroll")).toBe("cash");
  });
  it("formats signed PNC aggregate values beyond bigint exactly", () => {
    expect(displayMoney({ currency: "USD", minor_units: "27670116110564327421" })).toBe("USD 276,701,161,105,643,274.21");
    expect(displayMoney({ currency: "USD", minor_units: "-18446744073709551614" })).toBe("-USD 184,467,440,737,095,516.14");
    expect(displayMoney(null)).toBe("Restricted");
  });
});
