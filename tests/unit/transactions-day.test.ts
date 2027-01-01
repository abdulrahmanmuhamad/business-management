import { describe, expect, it } from "vitest";
import { businessDayText, dayButtonText, dayTodos, dropTotals, entryDetail, filterEntries, moneyText, noFilters, payoutTotals, periodText, pncCard, showCount, type Entry } from "../../apps/web/lib/transactions-day";

const labels = { pnc_safe: "PNC Safe", reg_safe: "Weekend Safe Drop", liquid_cash: "1's and 5's" }, day = { date: "2026-12-18", timezone: "America/New_York", cutoff: "22:00" };
let id = 0;
const entry = (values: Partial<Entry>): Entry => ({ id: String(++id), category_name: null, kind: "safe_drop", version: 1, status: "active", projection: "authorized", occurred_at: "2026-12-18T21:20:00Z", created_at: "2026-12-18T21:22:00Z",
  category: null, purpose: null, method: null, amount: { currency: "USD", minor_units: "50000" }, notes: "", invoice_number: null, check_number: null, payee: null, pay_period: null, author_id: "m", author: "Mohamed", mine: false,
  evidence_ids: ["e"], pnc_day: null, cancelled: null, can_correct: true, can_cancel: true, ...values });
const private_ = entry({ kind: "payout", purpose: "Payroll", projection: "restricted", amount: null, occurred_at: null, author_id: null, author: null, evidence_ids: null, notes: null });
const list = [entry({ category: "PNC Safe", pnc_day: "2026-12-19", occurred_at: "2026-12-19T03:25:00Z", amount: { currency: "USD", minor_units: "31000" } }),
  entry({ category: "Reg Safe", evidence_ids: [] }), entry({ category: "Liquid Cash", amount: { currency: "USD", minor_units: "5800" }, status: "cancelled", evidence_ids: [], cancelled: { at: "", by: "Sara", reason: "typed twice" } }),
  entry({ kind: "payout", purpose: "Vendor", method: "Check", check_number: "1043", invoice_number: "HB2207", payee: "Harbor Beverage", amount: { currency: "USD", minor_units: "41275" }, mine: true, author_id: "me" }),
  entry({ kind: "payout", purpose: "Payroll", method: "Cash", payee: "Omar", notes: "Pay Dec 14 – Dec 20", pay_period: { from: "2026-12-14", through: "2026-12-20" }, amount: { currency: "USD", minor_units: "30000" } }), private_];
const ebt = (clockDay = "2026-12-18") => ({ total_cents: 38320, business_date: "2026-12-18", today: clockDay, shifts: [{ label: "Morning", start: "07:00", total_cents: 21430, entries: [1] }, { label: "Evening", start: "15:00", total_cents: 16890, entries: [1] }, { label: "Night", start: "23:00", total_cents: 0, entries: [] }] });
const pnc = { date: "2026-12-18", cutoff: "22:00", setup: true, owner: true, receipt_cents: 264000, drops_cents: 214000, difference_cents: 50000, reading: false, waiting_receipt_id: null, can_write: true, status: "difference" } as const;

describe("Daily transactions", () => {
  it("adds up active entries only, and says how many payments are private", () => {
    expect(dropTotals(list, labels)).toEqual({ count: 2, total: 81000n, pnc: 31000n, regular: 50000n, liquid: 0n, added: [] });
    expect(payoutTotals(list, labels, 38320)).toEqual({ count: 3, recorded: 71275n, total: 109595n, cash: 30000n, check: 41275n, added: [], hidden: 1 });
    expect(moneyText("27670116110564327421")).toBe("$276,701,161,105,643,274.21");
    expect(moneyText(-5n)).toBe("−$0.05");
  });
  // Owner, 31 Dec 2026: a category the store added has its own line, and the lines always add up to the total.
  it("gives an added category its own line beside Cash and Check", () => {
    const atm = "cat:10000000-0000-4000-8000-000000000001", old = "cat:10000000-0000-4000-8000-000000000002", fund = "cat:10000000-0000-4000-8000-000000000003", propane = "cat:10000000-0000-4000-8000-000000000004";
    const own = { ...labels, vendor: "Supplier", added: [{ key: atm, kind: "payout", name: "ATM", removed: false }, { key: propane, kind: "payout", name: "Propane refund", removed: false }, { key: old, kind: "payout", name: "Lotto float", removed: true }, { key: fund, kind: "safe_drop", name: "Change fund", removed: false }] } as const;
    const money = (cents: string) => ({ currency: "USD", minor_units: cents }), more = [...list, entry({ kind: "payout", purpose: atm, category_name: "ATM", method: "Cash", amount: money("200000") }), entry({ kind: "payout", purpose: atm, category_name: "ATM", method: "Check", amount: money("100") }),
      entry({ category: fund, category_name: "Change fund", amount: money("30000") }), entry({ kind: "payout", purpose: atm, category_name: "ATM", method: "Cash", status: "cancelled", amount: money("999") })];
    const paid = payoutTotals(more, own, 38320), dropped = dropTotals(more, own);
    expect(paid).toMatchObject({ recorded: 271375n, total: 309695n, cash: 30000n, check: 41275n, added: [{ key: atm, name: "ATM", cents: 200100n }, { key: propane, name: "Propane refund", cents: 0n }] });
    expect(paid.cash + paid.check + 38320n + paid.added.reduce((sum, item) => sum + item.cents, 0n)).toBe(paid.total);
    expect(dropped).toMatchObject({ total: 111000n, added: [{ key: fund, name: "Change fund", cents: 30000n }] });
    // A removed one shows only on a day it was used; one these names do not have yet uses the name sent with the entry.
    expect(payoutTotals([...more, entry({ kind: "payout", purpose: old, category_name: "Lotto float", method: "Cash" })], own).added.map((item) => item.name)).toEqual(["ATM", "Propane refund", "Lotto float"]);
    expect(payoutTotals(more, labels).added).toEqual([{ key: atm, name: "ATM", cents: 200100n }]);
    expect(filterEntries(more, { ...noFilters, category: atm }, () => "")).toHaveLength(2);
    expect(filterEntries(more, { ...noFilters, category: "Payroll" }, () => "")).toHaveLength(2);
    expect(entryDetail(list[3] as Entry, { ...day, labels: own })).toBe("Supplier · Check 1043 · Invoice HB2207");
  });
  it("says what an entry is in one line", () => {
    expect(list.map((item) => entryDetail(item, day))).toEqual(["After 10 PM, so it counts for Saturday", "", "Cancelled by Sara: “typed twice”", "Vendor · Check 1043 · Invoice HB2207", "Cash · Omar · Pay period Dec 14 – 20", "Only people who may see pay can open it"]);
    expect(entryDetail(entry({ category: "PNC Safe", pnc_day: "2026-12-14" }), day)).toBe("Counts on the Mon, Dec 14 PNC report");
    expect(periodText("2026-12-28", "2027-01-03")).toBe("Dec 28 – Jan 3");
  });
  it("filters by kind, missing photo, person and words, with cancelled entries on their own", () => {
    expect((["all", "drops", "payouts", "photo", "cancelled"] as const).map((show) => showCount(list, show))).toEqual([5, 2, 3, 1, 1]);
    const text = (item: Entry) => `${item.payee ?? ""} ${item.invoice_number ?? ""} ${item.amount === null ? "" : moneyText(item.amount.minor_units)}`;
    const find = (value: Partial<typeof noFilters>) => filterEntries(list, { ...noFilters, ...value }, text);
    expect(find({ text: "harbor hb22" })).toEqual([list[3]]);
    expect(find({ text: "$412.75" })).toEqual([list[3]]);
    expect(find({ text: "pepsi" })).toEqual([]);
    expect(find({ who: "me" })).toEqual([list[3]]);
    expect(find({ who: "m", show: "drops" })).toHaveLength(2);
  });
  it("lists what is left to do, and not a shift that has not started", () => {
    expect(dayTodos({ entries: list, ebt: ebt(), pnc, labels, clock: "23:05" }).map((todo) => [todo.title, todo.note, todo.action])).toEqual([
      ["1 entry has no photo", "Weekend Safe Drop $500.00", "Show"], ["Night shift EBT not entered", "Morning $214.30 · Evening $168.90", "Enter"], ["PNC is off by $500.00", "See what can fix it, or write a reason", "Fix"]]);
    expect(dayTodos({ entries: [], ebt: ebt(), pnc: { ...pnc, status: "matched" }, labels, clock: "12:00" })).toEqual([]);
    expect(dayTodos({ entries: [], ebt: ebt("2026-12-20"), pnc: { ...pnc, status: "no_receipt" }, labels, clock: "01:00" }).map((todo) => todo.kind)).toEqual(["ebt", "pnc-receipt"]);
    expect(dayTodos({ entries: [], ebt: null, pnc: { ...pnc, setup: false }, labels, clock: "01:00" })).toEqual([]);
  });
  it("words the PNC card for each state", () => {
    expect(pncCard(pnc)).toEqual({ tag: "Needs a reason", tone: "bad", figure: "+$500.00", note: "Receipt above drops" });
    expect(pncCard({ ...pnc, difference_cents: -22000, status: "explained" })).toMatchObject({ tag: "Explained", figure: "−$220.00", note: "Receipt below drops" });
    expect(pncCard({ ...pnc, status: "open" }).tag).toBe("Open until 10 PM");
    expect(pncCard({ ...pnc, reading: true }).tag).toBe("Reading");
    expect(businessDayText("00:00:00", "22:00")).toBe("Business day runs midnight to midnight. A PNC day runs 10 PM to 10 PM.");
    expect(businessDayText("05:30:00", null)).toBe("Business day runs 5:30 AM to 5:30 AM.");
  });
});

describe("the date button", () => {
  it("adds the year only to a day that is not today, yesterday or tomorrow", () => {
    // On 1 January "Yesterday · Thu, Dec 31, 2026" was wider than a phone.
    expect(dayButtonText("2027-01-01", "2027-01-01")).toBe("Today · Fri, Jan 1");
    expect(dayButtonText("2026-12-31", "2027-01-01")).toBe("Yesterday · Thu, Dec 31");
    expect(dayButtonText("2027-01-01", "2026-12-31")).toBe("Tomorrow · Fri, Jan 1");
    expect(dayButtonText("2026-12-30", "2027-01-01")).toBe("Wed, Dec 30, 2026");
    expect(dayButtonText("2027-01-05", "2027-01-01")).toBe("Tue, Jan 5");
  });
});
