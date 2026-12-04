import { describe, expect, it } from "vitest";
import type { AccountantCash, AccountantLottery, AccountantPay, AccountantSummary } from "@bm/database";
import { cashMoveName, cashNet, cellText, changeHref, hoursText, overShort, paymentFor, periodOf, summaryGroups, summaryTiles, whenChoices, whereChoices } from "../../apps/web/lib/accountant-view.js";
import { cashSheets, csv, lotterySheets, paySheets, splitByLocation, type Sheet } from "../../apps/web/lib/accountant-export.js";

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

// Owner, 20 Nov 2026: Employee pay, Cash & bank, Lottery & EBT (migration 171).
describe("pay, cash and lottery", () => {
  it("a change in pay, cash or lottery opens that page", () => {
    for (const [area, page] of [["pay", "pay"], ["cash", "cash"], ["lottery_ebt", "lottery"]] as const) {
      expect(changeHref({ area, location_id: "l", month: "2026-10-01", record_type: "x", record_id: null })).toBe(`/accountant/${page}?where=loc%3Al&when=2026-10`);
    }
  });

  it("names what a payment covered, hours, and lottery over / short as actual − register", () => {
    const pay = { record_id: "r", location_id: "l", date: "2026-10-31", name: "Ahmed Saleh", method: "Cash" as const, amount: 5000, check_number: null };
    expect(paymentFor({ ...pay, for: [{ advance: false, start: "2026-10-01", end: "2026-10-31", amount: 5000 }] })).toBe("Pay 1 Oct – 31 Oct");
    expect(paymentFor({ ...pay, for: [{ advance: true, start: null, end: null, amount: 5000 }] })).toBe("Advance");
    expect(paymentFor({ ...pay, for: null })).toBe("—");
    expect([hoursText(8 * 3600), hoursText(5400)]).toEqual(["8.00", "1.50"]);
    expect([overShort(50000, 49000), overShort(null, 100), overShort(100, null)]).toEqual([-1000, null, null]);
  });

  const cash: AccountantCash = { from: "2026-10-01", through: "2026-10-31", locations: [{ id: "l", name: "Liberty", llc: "A" }], drops: [], pnc_days: [], tills: [], short_over: {},
    movements: [
      { id: "1", kind: "transfer", date: "2026-10-02", cents: 200000, from: { location_id: "l", text: "Liberty · 1's and 5's" }, to: { location_id: null, text: "Another location" },
        side: "out", location_id: "l", by: "Owner", note: null, state: "active", undo_reason: null },
      { id: "2", kind: "transfer", date: "2026-10-03", cents: 50000, from: { location_id: null, text: "Owner" }, to: { location_id: "l", text: "Liberty · 1's and 5's" },
        side: "in", location_id: "l", by: "Owner", note: null, state: "active", undo_reason: null },
      { id: "3", kind: "transfer", date: "2026-10-04", cents: 999, from: { location_id: "l", text: "Liberty · 1's and 5's" }, to: { location_id: null, text: "Another location" },
        side: "out", location_id: "l", by: "Owner", note: null, state: "undone", undo_reason: "Typed twice" },
      { id: "4", kind: "convert", date: "2026-10-05", cents: 30000, from: { location_id: "l", text: "Liberty · Weekend Safe Drop" }, to: { location_id: "l", text: "Liberty · PNC" },
        side: "inside", location_id: "l", by: "Automatic", note: null, state: "active", undo_reason: null },
      { id: "5", kind: "pickup", date: "2026-10-06", cents: 10000, from: { location_id: "l", text: "Liberty · 1's and 5's" }, to: { location_id: null, text: "Picked up" },
        side: "out", location_id: "l", by: "Owner", note: null, state: "active", undo_reason: null }] };

  it("counts only active transfers in and out, and names each movement", () => {
    expect(cashNet(cash)).toBe(-150000);
    expect(cash.movements.map(cashMoveName)).toEqual(["Transfer", "Transfer", "Transfer", "Weekend money to PNC (automatic)", "Picked up"]);
    const moved = cashSheets(cash, "October 2026").find(s => s.name === "Money moved");
    expect(moved?.rows.map(r => r[5])).toEqual([-2000, 500, -9.99, 300, -100]);
    expect(moved?.rows[2]?.[8]).toBe("Typed twice");
  });

  it("shows pay rates in the file only when the owner allows them", () => {
    const pay: AccountantPay = { from: "2026-10-01", through: "2026-10-31", locations: [{ id: "l", name: "Liberty", llc: "A" }], show_rates: false, payments: [],
      people: [{ location_id: "l", name: "Ahmed Saleh", paid_seconds: 8 * 3600, overtime_seconds: 0, earned: 12000, paid: 5000, rate_missing: false, rate: null }] };
    const hidden = paySheets(pay, "October 2026")[0];
    expect(hidden?.headers).not.toContain("Rate / hour");
    expect(hidden?.headers).toEqual(expect.arrayContaining(["Amount due", "Paid", "Remaining"]));
    expect(hidden?.rows[0]).toEqual(["Ahmed Saleh", "Liberty", 8, 0, 120, 50, 70, null]);
    const shown = paySheets({ ...pay, show_rates: true, people: pay.people.map(x => ({ ...x, rate: "15.0000" })) }, "October 2026")[0];
    expect(shown?.rows[0]).toEqual(["Ahmed Saleh", "Liberty", 8, 0, 15, 120, 50, 70, null]);
  });

  it("writes lottery days with over / short and scratch-offs per game", () => {
    const l: AccountantLottery = { from: "2026-10-01", through: "2026-10-31", locations: [{ id: "l", name: "Liberty", llc: "A" }],
      days: [{ location_id: "l", date: "2026-10-02", entered: true, lotto_register: 50000, lotto_actual: 49000, scratch_register: 5200, scratch_actual: 5000, scratch_missing: 0,
        payout_register: 12000, payout_actual: 12000, ebt: 2500 }],
      games: [{ location_id: "l", game: "Lucky 7s", ticket: 500, tickets: 10, cents: 5000 }] };
    const [days, games] = lotterySheets(l, "October 2026");
    expect(days?.rows[0]).toEqual(["2026-10-02", "Liberty", 500, 490, -10, 52, 50, -2, 120, 120, 0, 25, null]);
    expect(games?.rows[0]).toEqual(["Liberty", "Lucky 7s", 5, 10, 50]);
  });
});
