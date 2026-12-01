import { describe, expect, it } from "vitest";
import { calendarDate } from "../../apps/web/lib/calendar-date";

// Post-#252 audit CP29: a date in a page's address is used only when it is a real day; anything else falls back.
describe("a calendar date from the address", () => {
  it.each([["2026-13-01"], ["2026-12-99"], ["2026-02-30"], ["2025-02-29"], [""], ["2026-1-01"], ["tomorrow"]])("refuses %s", (value) => {
    expect(calendarDate(value)).toBe("");
  });
  it("refuses something that is not text", () => {
    expect(calendarDate(undefined)).toBe("");
    expect(calendarDate(["2026-12-07"])).toBe("");
    expect(calendarDate(20261207)).toBe("");
  });
  it("keeps a real day, including 29 February in a leap year", () => {
    expect(calendarDate("2028-02-29")).toBe("2028-02-29");
    expect(calendarDate("2026-12-07")).toBe("2026-12-07");
  });
});
