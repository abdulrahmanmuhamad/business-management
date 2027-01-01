import type { AccountantArea, AccountantCash, AccountantMe, AccountantPayPayment, AccountantSummary, FuelProduct } from "@bm/database";

/**
 * The accountant's pages (owner, 20 Nov 2026; canvas boards Main, Phone, Payouts, AcctFuel, Changes, Exports):
 * where (all his locations, one LLC, one location) and when (a month, a quarter, a year or custom dates), money and
 * gallons as the canvas writes them, and the Summary table rows (page, phone cards and Excel use the same rows).
 */
export interface Period { readonly when: string; readonly from: string; readonly through: string; readonly label: string; readonly short: string; readonly month: boolean }
export interface Choice { readonly value: string; readonly label: string; readonly short: string }

const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const pad = (n: number) => String(n).padStart(2, "0");
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const date = /^\d{4}-\d{2}-\d{2}$/u;

/** Today in the business's time zone (Eastern unless the stations say otherwise). */
export function todayIn(timezone = "America/New_York"): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

/** The period a "when" names. The default is last month, the one an accountant works on. */
export function periodOf(when: string | undefined, from: string | undefined, through: string | undefined, today: string): Period {
  const m = /^(\d{4})-(\d{2})$/u.exec(when ?? ""), q = /^(\d{4})-Q([1-4])$/u.exec(when ?? ""), y = /^(\d{4})$/u.exec(when ?? "");
  if (when === "custom" && date.test(from ?? "") && date.test(through ?? "") && (from ?? "") <= (through ?? "")) {
    const f = from ?? "", t = through ?? "";
    return { when: "custom", from: f, through: t, label: `${dayText(f)} – ${dayText(t)}`, short: `${dayText(f)} – ${dayText(t)}`, month: false };
  }
  if (m) {
    const year = Number(m[1]), month = Number(m[2]);
    if (month >= 1 && month <= 12) return { when: `${m[1]}-${m[2]}`, from: `${m[1]}-${m[2]}-01`, through: `${m[1]}-${m[2]}-${pad(lastDay(year, month))}`,
      label: `${monthNames[month - 1]} ${year}`, short: `${monthNames[month - 1]?.slice(0, 3)} ${year}`, month: true };
  }
  if (q) {
    const year = Number(q[1]), n = Number(q[2]), first = (n - 1) * 3 + 1;
    return { when: `${year}-Q${n}`, from: `${year}-${pad(first)}-01`, through: `${year}-${pad(first + 2)}-${pad(lastDay(year, first + 2))}`, label: `Q${n} ${year}`, short: `Q${n} ${year}`, month: false };
  }
  if (y) return { when: y[1] ?? "", from: `${y[1]}-01-01`, through: `${y[1]}-12-31`, label: y[1] ?? "", short: y[1] ?? "", month: false };
  const [ty, tm] = today.split("-").map(Number) as [number, number];
  const prev = tm === 1 ? `${ty - 1}-12` : `${ty}-${pad(tm - 1)}`;
  return periodOf(prev, undefined, undefined, today);
}

/** The "When" choices: the last 24 months, the last 8 quarters, the last 3 years, custom dates. */
export function whenChoices(today: string): readonly Choice[] {
  const [ty, tm] = today.split("-").map(Number) as [number, number];
  const out: Choice[] = [];
  for (let i = 0; i < 24; i += 1) {
    const total = ty * 12 + (tm - 1) - i, y = Math.floor(total / 12), mo = (total % 12) + 1;
    out.push({ value: `${y}-${pad(mo)}`, label: `${monthNames[mo - 1]} ${y}`, short: `${monthNames[mo - 1]?.slice(0, 3)} ${y}` });
  }
  const tq = Math.floor((tm - 1) / 3);
  for (let i = 0; i < 8; i += 1) {
    const total = ty * 4 + tq - i, y = Math.floor(total / 4), n = (total % 4) + 1;
    out.push({ value: `${y}-Q${n}`, label: `Q${n} ${y}`, short: `Q${n} ${y}` });
  }
  for (let i = 0; i < 3; i += 1) out.push({ value: String(ty - i), label: String(ty - i), short: String(ty - i) });
  out.push({ value: "custom", label: "Custom dates…", short: "Custom…" });
  return out;
}

/** The "Where" choices: all his locations, each LLC, each location. */
export function whereChoices(me: AccountantMe): readonly Choice[] {
  const entities = me.legal_entities ?? [];
  const count = entities.reduce((n, e) => n + e.locations.length, 0);
  const out: Choice[] = [{ value: "all", label: `All my locations (${count})`, short: `All (${count})` }];
  if (entities.length > 1 || count > 1) {
    for (const e of entities) if (entities.length > 1) out.push({ value: `llc:${e.id}`, label: `${e.name} · ${e.locations.length} location${e.locations.length === 1 ? "" : "s"}`, short: e.name });
    for (const e of entities) for (const l of e.locations) out.push({ value: `loc:${l.id}`, label: l.name, short: l.name });
  }
  return out;
}

export function placeOf(where: string | undefined, me: AccountantMe): Choice {
  const choices = whereChoices(me);
  return choices.find(c => c.value === where) ?? choices[0] ?? { value: "all", label: "All my locations", short: "All" };
}

export function query(place: string, period: Period, more: Record<string, string> = {}): string {
  const p = new URLSearchParams({ where: place, when: period.when, ...(period.when === "custom" ? { from: period.from, through: period.through } : {}), ...more });
  return p.toString();
}

const usdFormat = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const intFormat = new Intl.NumberFormat("en-US");
/** $1,234.56; −$12.40 (the canvas minus sign). */
export const usd = (cents: number) => (cents < 0 ? "−" : "") + usdFormat.format(Math.abs(cents) / 100);
/** +$3.10 / −$12.40 / $0.00. */
export const signed = (cents: number) => cents === 0 ? usd(0) : (cents > 0 ? "+" : "") + usd(cents);
export const count = (n: number) => intFormat.format(n);
/** $0.0800 per gallon from a rate × 10,000. */
export const rate4 = (e4: number) => `$${(e4 / 10000).toFixed(4)}`;

/** What a pay payment covered: "Pay 1 Nov – 30 Nov", or "Advance". */
export function paymentFor(p: AccountantPayPayment): string {
  if (!p.for || p.for.length === 0) return "—";
  return p.for.map(x => x.advance ? "Advance" : x.start && x.end ? `Pay ${dayText(x.start, false)} – ${dayText(x.end, false)}` : "Pay").join(", ");
}

type CashMove = AccountantCash["movements"][number];
/** "Transfer", "Picked up", "Weekend money to PNC" (automatic or not). */
export function cashMoveName(m: CashMove): string {
  return m.kind === "pickup" ? "Picked up" : m.kind === "convert" ? `Weekend money to PNC${m.by === "Automatic" ? " (automatic)" : ""}` : "Transfer";
}
/** Transfers in minus transfers out of the chosen places (as the Summary's "Transfers in / out"). */
export const cashNet = (c: AccountantCash) => c.movements.reduce((n, m) =>
  m.kind !== "transfer" || m.state !== "active" || m.side === "inside" ? n : n + (m.side === "in" ? m.cents : -m.cents), 0);

/** 8.00 hours from seconds. */
export const hoursText = (seconds: number) => (seconds / 3600).toFixed(2);
/** Actual − Register (the app's lottery rule); null when either is not typed. */
export const overShort = (register: number | null, actual: number | null) => register === null || actual === null ? null : actual - register;

export function dayText(value: string, year = true): string {
  return new Date(`${value}T12:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}) });
}

export const gradeName: Readonly<Record<FuelProduct, string>> = { regular: "Regular", mid: "Mid-grade", premium: "Premium", diesel: "Diesel" };
export const grades: readonly FuelProduct[] = ["regular", "mid", "premium", "diesel"];

export type CellKind = "money" | "gallons" | "count" | "signed";
export interface SummaryRow {
  readonly group: string; readonly label: string; readonly kind: CellKind; readonly bold?: boolean;
  readonly cells: readonly (number | null)[]; readonly total: number | null; readonly marks: readonly boolean[]; readonly href: string | null;
}
export interface SummaryGroup { readonly title: string; readonly area: AccountantArea | "fuel_payouts"; readonly rows: readonly SummaryRow[] }

type PayoutSums = NonNullable<AccountantSummary["by_location"][string]["payouts"]>;
/** Everything in Money out: the three standard kinds and the categories a store added. */
export const moneyOut = (p: PayoutSums | null | undefined): number => (p?.vendors ?? 0) + (p?.pay ?? 0) + (p?.owner ?? 0) + (p?.added ?? []).reduce((n, x) => n + x.cents, 0);
/** The payout categories stores added, one per name: the same name at several stores is one line (owner, 31 Dec 2026). */
export function addedPayouts(all: readonly (PayoutSums | null | undefined)[]): readonly { readonly name: string; readonly cells: readonly number[] }[] {
  const names = new Map<string, string>();
  for (const p of all) for (const x of p?.added ?? []) if (!names.has(x.name.toLowerCase())) names.set(x.name.toLowerCase(), x.name);
  return [...names].sort((a, b) => a[0].localeCompare(b[0])).map(([key, name]) => ({ name, cells: all.map(p => (p?.added ?? []).filter(x => x.name.toLowerCase() === key).reduce((n, x) => n + x.cents, 0)) }));
}

/** The Summary table: groups and rows, one cell per location and a total, only for the areas he may see. */
export function summaryGroups(s: AccountantSummary): readonly SummaryGroup[] {
  const locs = s.locations.map(l => s.by_location[l.id] ?? {});
  const has = (a: AccountantArea) => s.areas.includes(a);
  const sum = (cells: readonly (number | null)[]) => cells.some(c => c !== null) ? cells.reduce<number>((n, c) => n + (c ?? 0), 0) : null;
  const sells = (i: number) => (locs[i]?.models ?? ["buy_sell"]).includes("buy_sell");
  const earns = (i: number) => (locs[i]?.models ?? []).includes("commission");
  const incomplete = locs.map(l => (l.sales?.incomplete ?? 0) > 0);
  const none = locs.map(() => false);
  const row = (group: string, label: string, kind: CellKind, cells: (number | null)[], href: string | null, marks = none, bold = false): SummaryRow =>
    ({ group, label, kind, cells, total: sum(cells), marks, href, bold });
  const groups: SummaryGroup[] = [];
  if (has("sales")) {
    const inside = locs.map(l => l.sales?.inside ?? 0), gas = locs.map((l, i) => sells(i) ? l.sales?.gas ?? 0 : null);
    const commission = locs.map((l, i) => earns(i) ? l.sales?.commission ?? 0 : null), tax = locs.map(l => l.sales?.taxes ?? 0);
    const rows = [row("sales", "Inside sales", "money", inside, "sales", incomplete)];
    if (gas.some(c => c !== null)) rows.push(row("sales", "Gas sales (buy & sell stations)", "money", gas, "sales", incomplete));
    if (commission.some(c => c !== null)) rows.push(row("sales", "Gas commission (commission stations)", "money", commission, "fuel"));
    rows.push(row("sales", "Sales tax collected", "money", tax, "sales", incomplete));
    rows.push(row("sales", "Total sales", "money", locs.map((_, i) => (inside[i] ?? 0) + (gas[i] ?? 0) + (commission[i] ?? 0) + (tax[i] ?? 0)), "sales", incomplete, true));
    groups.push({ title: "Sales (POS day report)", area: "sales", rows });
  }
  if (has("fuel")) {
    const rows = grades.filter(g => locs.some(l => (l.gallons?.[g] ?? null) !== null))
      .map(g => row("gallons", gradeName[g], "gallons", locs.map(l => l.gallons?.[g] ?? 0), "fuel"));
    if (rows.length > 0) groups.push({ title: "Gallons", area: "fuel", rows });
    if (locs.some((_, i) => sells(i))) {
      const missing = locs.map(l => (l.fuel?.missing ?? 0) > 0);
      groups.push({ title: "Fuel cost (delivery invoices, taxes included)", area: "fuel", rows: [
        row("fuel", "Fuel bought", "money", locs.map((l, i) => sells(i) ? l.fuel?.bought ?? 0 : null), "fuel", missing),
        row("fuel", "Deliveries missing a cost", "count", locs.map((l, i) => sells(i) ? l.fuel?.missing ?? 0 : null), "fuel")] });
    }
  }
  if (has("lottery_ebt")) groups.push({ title: "How customers paid", area: "lottery_ebt", rows: [row("paid", "EBT", "money", locs.map(l => l.ebt ?? 0), "lottery")] });
  if (has("payouts")) groups.push({ title: "Money out", area: "payouts", rows: [
    row("out", "Vendors", "money", locs.map(l => l.payouts?.vendors ?? 0), "payouts?kind=vendor"),
    // Employee pay only with that switch (migration 173): a total can show one person's pay at a small station.
    ...(has("pay") ? [row("out", "Employee pay", "money", locs.map(l => l.payouts?.pay ?? 0), "payouts?kind=pay")] : []),
    row("out", "Owner expenses", "money", locs.map(l => l.payouts?.owner ?? 0), "payouts?kind=owner"),
    ...addedPayouts(locs.map(l => l.payouts)).map(x => row("out", x.name, "money", [...x.cells], `payouts?kind=category&name=${encodeURIComponent(x.name)}`))] });
  if (has("cash")) groups.push({ title: "Cash", area: "cash", rows: [
    row("cash", "Safe drops", "money", locs.map(l => l.cash?.safe_drops ?? 0), "cash"),
    row("cash", "PNC safe (to the bank)", "money", locs.map(l => l.cash?.pnc_drops ?? 0), "cash"),
    row("cash", "Cash over / short", "signed", locs.map(l => l.cash?.short_over ?? 0), "cash"),
    row("cash", "Transfers in / out", "signed", locs.map(l => l.cash?.transfers ?? 0), "cash")] });
  return groups;
}

export function cellText(kind: CellKind, value: number | null): string {
  if (value === null) return "—";
  return kind === "money" ? usd(value) : kind === "signed" ? signed(value) : count(value);
}

/** The four boxes above the table. */
export function summaryTiles(s: AccountantSummary): readonly { readonly label: string; readonly value: string }[] {
  const locs = Object.values(s.by_location);
  const add = (f: (l: (typeof locs)[number]) => number) => locs.reduce((n, l) => n + f(l), 0);
  const out: { label: string; value: string }[] = [];
  if (s.areas.includes("sales")) out.push({ label: "Total sales", value: usd(add(l => (l.sales?.inside ?? 0) + (l.sales?.gas ?? 0) + (l.sales?.commission ?? 0) + (l.sales?.taxes ?? 0))) });
  if (s.areas.includes("fuel")) out.push({ label: "Gallons sold", value: count(add(l => Object.values(l.gallons ?? {}).reduce((n, g) => n + (g ?? 0), 0))) });
  const fuel = s.areas.includes("fuel"), out_ = s.areas.includes("payouts");
  if (fuel || out_) out.push({ label: fuel && out_ ? "Fuel bought + money out" : fuel ? "Fuel bought" : "Money out",
    value: usd(add(l => (fuel ? l.fuel?.bought ?? 0 : 0) + (out_ ? moneyOut(l.payouts) : 0))) });
  if (s.areas.includes("sales")) out.push({ label: "Sales tax collected", value: usd(add(l => l.sales?.taxes ?? 0)) });
  return out;
}

/** "Vendor payout to Coastal Repair Co." from the change line's label. */
export const changeTitle = (label: string) => label.replace(/^Vendor payout · /u, "Vendor payout to ").replace(/^Fuel invoice · /u, "Fuel delivery cost · ");

/** The accountant page a change opens. */
export function changeHref(c: { readonly area: string; readonly location_id: string; readonly month: string; readonly record_type: string; readonly record_id: string | null }): string {
  const where = `loc:${c.location_id}`, when = c.month.slice(0, 7);
  const pages: Readonly<Record<string, string>> = { payouts: "/accountant/payouts", fuel: "/accountant/fuel", sales: "/accountant/sales",
    pay: "/accountant/pay", cash: "/accountant/cash", lottery_ebt: "/accountant/lottery" };
  const base = pages[c.area] ?? "/accountant";
  const p = new URLSearchParams({ where, when, ...(c.area === "payouts" && c.record_id ? { record: c.record_id } : {}) });
  return `${base}?${p.toString()}`;
}
