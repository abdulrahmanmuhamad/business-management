import { describe, expect, it } from "vitest";
import type { AccountantSummary } from "@bm/database";
import { cellText, changeHref, periodOf, summaryGroups, summaryTiles, whenChoices, whereChoices } from "../../apps/web/lib/accountant-view.js";
import { csv, splitByLocation, type Sheet } from "../../apps/web/lib/accountant-export.js";

// Owner, 20 Nov 2026: the accountant's pages (canvas boards Main, Payouts, AcctFuel, Changes, Exports).
describe("where and when", () => {
  it("names a month, a quarter, a year or custom dates; last month by default", () => {
    expect(periodOf(undefined, undefined, undefined, "2026-11-20")).toMatchObject({ when: "2026-10", from: "2026-10-01", through: "2026-10-31", label: "October 2026", month: true });
    expect(periodOf(undefined, undefined, undefined, "2027-01-05")).toMatchObject({ when: "2026-12", through: "2026-12-31" });
    expect(periodOf("2024-02", undefined, undefined, "2026-11-20")).toMatchObject({ through: "2024-02-29" });
    expect(periodOf("2026-Q4", undefined, undefined, "2026-11-20")).toMatchObject({ from: "2026-10-01", through: "2026-12-31", label: "Q4 2026", month: false });
    expect(periodOf("2026", undefined, undefined, "2026-11-20")).toMatchObject({ from: "2026-01-01", through: "2026-12-31" });
    expect(periodOf("custom", "2026-10-03", "2026-10-09", "2026-11-20")).toMatchObject({ from: "2026-10-03", through: "2026-10-09", month: false });
    // Backwards custom dates fall back to last month.
    expect(periodOf("custom", "2026-10-09", "2026-10-03", "2026-11-20").when).toBe("2026-10");
    const choices = whenChoices("2026-11-20").map(c => c.value);
    expect(choices.slice(0, 2)).toEqual(["2026-11", "2026-10"]);
    expect(choices).toContain("2026-Q4");
    expect(choices.at(-1)).toBe("custom");
  });

  it("offers all his locations, each LLC and each location", () => {
    const me = { accountant: true, legal_entities: [
      { id: "a", name: "LLC A", locations: [{ id: "1", name: "Liberty", timezone: "UTC" }, { id: "2", name: "Park", timezone: "UTC" }] },
      { id: "b", name: "LLC B", locations: [{ id: "3", name: "Dolfield", timezone: "UTC" }] }] };
    expect(whereChoices(me).map(c => c.label)).toEqual(["All my locations (3)", "LLC A · 2 locations", "LLC B · 1 location", "Liberty", "Park", "Dolfield"]);
  });
});

describe("summary rows", () => {
  const summary: AccountantSummary = { from: "2026-10-01", through: "2026-10-31", areas: ["sales", "fuel", "payouts"], month: null,
    locations: [{ id: "l", name: "Liberty", llc: "A" }, { id: "p", name: "Park", llc: "A" }],
    by_location: {
      l: { models: ["buy_sell"], sales: { inside: 100, gas: 300, taxes: 6, commission: 0, counted: 31, incomplete: 0, missing_days: [] }, gallons: { regular: 10 },
        fuel: { bought: 250, fuel: 200, taxes: 50, deliveries: 2, missing: 1 }, payouts: { vendors: 5, pay: 0, owner: 1, count: 2 } },
      p: { models: ["commission"], sales: { inside: 50, gas: 0, taxes: 3, commission: 20, counted: 29, incomplete: 2, missing_days: ["2026-10-14", "2026-10-15"] },
        gallons: { regular: 7 }, fuel: { bought: 0, fuel: 0, taxes: 0, deliveries: 0, missing: 0 }, payouts: { vendors: 0, pay: 0, owner: 0, count: 0 } } } };

  it("gas sales only at buy-and-sell stations, commission only at commission stations, incomplete marks", () => {
    const groups = summaryGroups(summary);
    expect(groups.map(g => g.title)).toEqual(["Sales (POS day report)", "Gallons", "Fuel cost (delivery invoices, taxes included)", "Money out"]);
    const sales = groups[0]?.rows ?? [];
    expect(sales.find(r => r.label.startsWith("Gas sales"))).toMatchObject({ cells: [300, null], total: 300 });
    expect(sales.find(r => r.label.startsWith("Gas commission"))).toMatchObject({ cells: [null, 20], total: 20 });
    expect(sales.find(r => r.label === "Total sales")).toMatchObject({ cells: [406, 73], total: 479, marks: [false, true], bold: true });
    expect(groups[2]?.rows[0]).toMatchObject({ cells: [250, null], marks: [true, false] });
    expect(summaryTiles(summary).map(t => [t.label, t.value])).toEqual([["Total sales", "$4.79"], ["Gallons sold", "17"], ["Fuel bought + money out", "$2.56"], ["Sales tax collected", "$0.09"]]);
    expect([cellText("money", -1240), cellText("signed", 310), cellText("gallons", 118904), cellText("money", null)]).toEqual(["−$12.40", "+$3.10", "118,904", "—"]);
  });

  it("a change opens its page for that station and month", () => {
    expect(changeHref({ area: "payouts", location_id: "l", month: "2026-10-01", record_type: "operation_record_revisions", record_id: "r" }))
      .toBe("/accountant/payouts?where=loc%3Al&when=2026-10&record=r");
  });
});

describe("files", () => {
  const sheet: Sheet = { name: "Payouts", title: "Payouts", headers: ["Date", "Location", "Note"], kinds: ["text", "text", "text"], locationColumn: 1,
    rows: [["2026-10-01", "Liberty", "=HYPERLINK(\"x\")"], ["2026-10-02", "Park", "Plain, with comma"]] };
  it("never lets a typed note run as a formula in CSV", () => {
    expect(csv(sheet)).toBe("Date,Location,Note\r\n2026-10-01,Liberty,\"'=HYPERLINK(\"\"x\"\")\"\r\n2026-10-02,Park,\"Plain, with comma\"\r\n");
  });
  it("adds one sheet per location", () => {
    expect(splitByLocation([sheet]).map(s => [s.name, s.rows.length])).toEqual([["Payouts", 2], ["Payouts · Liberty", 1], ["Payouts · Park", 1]]);
  });
});
