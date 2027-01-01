import { describe, expect, it } from "vitest";
import { categoryHref, changeText, entryCount, periodLabel, periodOf, periodProblem } from "../../apps/web/app/categories/model";
import { addedPayouts, moneyOut } from "../../apps/web/lib/accountant-view";

// Owner, 31 Dec 2026: the Categories page.
describe("Categories page", () => {
  it("reads a period from the address, weeks from Monday, and falls back to today", () => {
    expect(periodOf("", "", "", "2027-01-03")).toEqual({ name: "today", from: "2027-01-03", through: "2027-01-03" });
    expect(periodOf("week", "", "", "2027-01-03")).toEqual({ name: "week", from: "2026-12-28", through: "2027-01-03" }); // a Sunday
    expect(periodOf("week", "", "", "2027-01-04")).toEqual({ name: "week", from: "2027-01-04", through: "2027-01-04" }); // a Monday
    expect(periodOf("month", "", "", "2027-02-10")).toEqual({ name: "month", from: "2027-02-01", through: "2027-02-10" });
    expect(periodOf("pick", "2026-12-01", "2026-12-31", "2027-01-03")).toEqual({ name: "pick", from: "2026-12-01", through: "2026-12-31" });
    expect(periodOf("pick", "2027-01-03", "2027-01-03", "2027-01-03").name).toBe("today"); // from a line on today's page
    for (const [from, through] of [["2026-12-31", "2026-12-01"], ["x", "2026-12-01"], ["2026-13-45", "2026-12-01"]] as const) expect(periodOf("pick", from, through, "2027-01-03").name).toBe("today");
  });
  it("says what is wrong with picked days, and names a period", () => {
    expect([periodProblem("", "2026-12-01"), periodProblem("2026-12-02", "2026-12-01"), periodProblem("2025-01-01", "2026-12-01"), periodProblem("2026-12-01", "2026-12-01")]).toEqual(["Pick both days.", "The first day must be before the last day.", "Pick one year or less.", ""]);
    expect([periodLabel({ from: "2027-01-04", through: "2027-01-04" }), periodLabel({ from: "2026-12-01", through: "2026-12-31" }), periodLabel({ from: "2026-12-28", through: "2027-01-03" })]).toEqual(["Mon, Jan 4, 2027", "Dec 1 – Dec 31, 2026", "Dec 28, 2026 – Jan 3, 2027"]);
    expect([entryCount(0), entryCount(1), entryCount(1200)]).toEqual(["No entries", "1 entry", "1,200 entries"]);
    expect(changeText({ action: "renamed", was: "ATM", now: "Cash machine", by: "O", at: "" })).toBe("ATM → Cash machine");
    expect(categoryHref("L", "Owner Expense", { name: "pick", from: "2026-12-01", through: "2026-12-31" })).toBe("/categories?location=L&category=Owner%20Expense&period=pick&from=2026-12-01&through=2026-12-31");
  });
  it("the accountant sees one line for a name, whichever store it is from, and money out includes it", () => {
    const one = { vendors: 100, pay: 20, owner: 3, count: 4, added: [{ key: "cat:a", name: "ATM", cents: 500 }] }, two = { vendors: 1, owner: 1, count: 2, added: [{ key: "cat:b", name: "atm", cents: 70 }, { key: "cat:c", name: "Float", cents: 9 }] };
    expect(addedPayouts([one as never, two as never, null])).toEqual([{ name: "ATM", cells: [500, 70, 0] }, { name: "Float", cells: [0, 9, 0] }]);
    expect([moneyOut(one as never), moneyOut(two as never), moneyOut(null)]).toEqual([623, 81, 0]);
  });
});
