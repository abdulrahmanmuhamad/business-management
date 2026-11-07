import { describe, expect, it } from "vitest";
import { commonTimezones, otherTimezones, parseFieldList, supportActions, supportRecordTypes } from "../../apps/web/lib/administration-options";

describe("setup form choices (Phase 4 step 5b)", () => {
  it("offers real time zones: common ones first, the rest without repeats", () => {
    const other = otherTimezones();
    expect(commonTimezones[0]).toEqual(["America/New_York", "Eastern time (New York)"]);
    expect(other.length).toBeGreaterThan(100);
    for (const [zone] of commonTimezones) expect(other).not.toContain(zone);
    for (const [zone] of commonTimezones) expect(() => new Intl.DateTimeFormat("en-US", { timeZone: zone })).not.toThrow();
  });

  it("keeps the stored names and gives plain labels", () => {
    expect(supportRecordTypes.map(([value]) => value)).toEqual(["operations", "payroll", "advances", "scheduling", "locations", "business_roles", "reports", "evidence", "retention"]);
    expect(supportActions.map(([value]) => value)).toEqual(["view", "create", "edit", "cancel", "approve", "export", "settings"]);
    for (const [, label] of [...supportRecordTypes, ...supportActions]) expect(label).not.toMatch(/_/u);
  });

  it("cleans a typed field list", () => {
    expect(parseFieldList(" a, b ,, c ")).toEqual(["a", "b", "c"]);
    expect(parseFieldList("")).toEqual([]);
  });
});
