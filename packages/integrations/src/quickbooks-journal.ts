import { createHash } from "node:crypto";

/**
 * QuickBooks journal entries (owner, 21 Nov 2026; canvas "Accountant · QuickBooks"). One location is one QuickBooks
 * company. A month becomes balanced journal entries: sales per day (or one for the month), lottery and till over/short
 * the same way, gas commission once a month, one entry per fuel delivery invoice and one per payout. The same entries
 * go to QuickBooks Online (option A) or into a .csv to import (option B). Money is in cents; nothing is rounded.
 */

export interface QbSourceDay { readonly date: string; readonly model: string; readonly status: string; readonly merch: number | null; readonly fuel: number | null; readonly taxes: number | null }
export interface QbSourcePayout {
  readonly record_id: string; readonly date: string; readonly purpose: "Vendor" | "Payroll" | "Owner Expense" | `cat:${string}`; /** The name of a category the store added. */ readonly category_name?: string | null; readonly method: "Cash" | "Check";
  readonly cents: number; readonly vendor_id: string | null; readonly vendor_name: string | null; readonly other_name: string | null;
  readonly invoice_number: string | null; readonly check_number: string | null; readonly payee: string | null; readonly note: string | null;
}
export interface QbSourceDelivery {
  readonly record_id: string; readonly date: string; readonly cost: "saved" | "missing" | "none"; readonly supplier: string | null; readonly invoice_number: string | null;
  readonly total_cents: number | null; readonly fuel_cents: number | null; readonly tax_cents: number | null;
}
export interface QbSource {
  readonly location_id: string; readonly location: string; readonly from: string; readonly through: string; readonly areas: readonly string[];
  readonly days?: readonly QbSourceDay[];
  readonly commission?: readonly { readonly product: string; readonly rate_e4: number | null; readonly gallons: number; readonly cents: number | null; readonly last_day: string }[];
  readonly deliveries?: readonly QbSourceDelivery[];
  readonly payouts?: readonly QbSourcePayout[];
  readonly vendors?: readonly { readonly id: string; readonly name: string }[];
  readonly lottery?: readonly { readonly date: string; readonly lotto: number | null; readonly scratch: number | null; readonly paid: number | null }[];
  readonly tills?: readonly { readonly date: string; readonly cents: number }[];
  /** Payroll payouts exist that this accountant may not see (no Employee pay switch); they are not in payouts. */
  readonly payroll_left_out?: boolean;
}
export interface QbAccount { readonly name: string; readonly id?: string | null }
export type QbAccounts = Readonly<Record<string, QbAccount>>;
export interface QbSettings { readonly entry_per: "day" | "month"; readonly accounts: QbAccounts }

export type Posting = "Debit" | "Credit";
export interface JournalLine { readonly key: string; readonly posting: Posting; readonly cents: number; readonly description: string }
export interface JournalEntry { readonly key: string; readonly doc: string; readonly date: string; readonly memo: string; readonly lines: readonly JournalLine[] }

/** Our lines, in the order of the matching table. */
export interface LineDef { readonly key: string; readonly label: string; readonly side: string; readonly hint: string; readonly optional?: boolean }
export const qbLineDefs: readonly LineDef[] = [
  { key: "undeposited", label: "Money taken in (card, cash and EBT)", side: "Debit", hint: "Usually Undeposited Funds" },
  { key: "inside_sales", label: "Inside sales", side: "Credit", hint: "An income account" },
  { key: "gas_sales", label: "Gas sales (stations that buy and sell)", side: "Credit", hint: "An income account" },
  { key: "sales_tax", label: "Sales tax collected", side: "Credit", hint: "A liability account, e.g. Sales tax payable" },
  { key: "commission_income", label: "Gas commission", side: "Credit", hint: "An income account" },
  { key: "commission_receivable", label: "Gas commission owed to you", side: "Debit", hint: "An asset account (not Accounts Receivable)" },
  { key: "fuel_cost", label: "Fuel bought (delivery invoices)", side: "Debit", hint: "Cost of goods sold" },
  { key: "fuel_taxes", label: "Fuel taxes and fees on invoices", side: "Debit", hint: "Cost of goods sold" },
  { key: "fuel_paid_from", label: "Fuel invoices paid from", side: "Credit", hint: "Your bank account (not Accounts Payable)" },
  { key: "vendor_payouts", label: "Vendor payouts (vendors without their own account)", side: "Debit", hint: "An expense account" },
  { key: "payroll", label: "Employee pay", side: "Debit", hint: "e.g. Payroll expenses:Wages" },
  { key: "owner_expense", label: "Owner expenses", side: "Debit", hint: "e.g. Owner's draw" },
  { key: "paid_cash", label: "Payouts paid in cash", side: "Credit", hint: "e.g. Cash on hand" },
  { key: "paid_check", label: "Payouts paid by check", side: "Credit", hint: "Your checking account" },
  { key: "lottery_sales", label: "Lottery sales (Lotto and scratch-offs)", side: "Credit", hint: "Leave empty if lottery is already in your POS sales", optional: true },
  { key: "lottery_paid", label: "Lottery paid out", side: "Debit", hint: "Needed when lottery sales are set" },
  { key: "over_short", label: "Till over / short", side: "Debit or credit", hint: "Leave empty to leave it out", optional: true }
];
/** A category the store added has its own line: "category:<id>", so a new name keeps its account. */
const added = (p: QbSourcePayout): string | null => p.purpose.startsWith("cat:") ? p.category_name ?? "Other" : null;
export const categoryKey = (purpose: string) => `category:${purpose.slice(4)}`;
const debitRole = (p: QbSourcePayout): string => p.purpose === "Payroll" ? "payroll" : p.purpose === "Owner Expense" ? "owner_expense" : added(p) !== null ? categoryKey(p.purpose) : "vendor_payouts";
const labels = new Map(qbLineDefs.map(d => [d.key, d.label]));
export const vendorKey = (vendorId: string) => `vendor:${vendorId}`;

const name = (a: QbAccounts, key: string) => a[key]?.name?.trim() ?? "";
const usd = (cents: number) => `$${(Math.abs(cents) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/gu, ",")}`;

/** Up to four letters and digits of the location name, for journal numbers: "Sunny Crown #299" → "SUNN". */
export function locationCode(location: string): string {
  return location.toUpperCase().replace(/[^A-Z0-9]/gu, "").slice(0, 4) || "LOC";
}

function line(key: string, cents: number, normal: Posting, description: string): JournalLine[] {
  if (!Number.isSafeInteger(cents)) throw new TypeError("Money must be whole cents.");
  if (cents === 0) return [];
  const flip: Posting = normal === "Debit" ? "Credit" : "Debit";
  return [{ key, posting: cents > 0 ? normal : flip, cents: Math.abs(cents), description }];
}

export interface Journal {
  readonly entries: readonly JournalEntry[];
  /** Our lines that need an account before this month can go (key and label). */
  readonly needed: readonly { readonly key: string; readonly label: string }[];
  /** What was left out and why, for the page. */
  readonly notes: readonly string[];
}

/** Which of our lines this location's data uses (for the matching table), vendors included. */
export function usedLines(source: QbSource): LineDef[] {
  const has = new Set<string>();
  const days = (source.days ?? []).filter(d => d.status === "counted");
  if (days.length > 0) { has.add("undeposited"); has.add("inside_sales"); has.add("sales_tax"); }
  if (days.some(d => (d.fuel ?? 0) !== 0)) has.add("gas_sales");
  if ((source.commission ?? []).some(c => (c.cents ?? 0) !== 0)) { has.add("commission_income"); has.add("commission_receivable"); }
  if ((source.deliveries ?? []).some(d => d.cost === "saved")) { has.add("fuel_cost"); has.add("fuel_taxes"); has.add("fuel_paid_from"); }
  for (const p of source.payouts ?? []) {
    has.add(debitRole(p));
    has.add(p.method === "Check" ? "paid_check" : "paid_cash");
  }
  if ((source.lottery ?? []).length > 0) { has.add("undeposited"); has.add("lottery_sales"); has.add("lottery_paid"); }
  if ((source.tills ?? []).length > 0) { has.add("undeposited"); has.add("over_short"); }
  const out = qbLineDefs.filter(d => has.has(d.key));
  const own = new Map((source.payouts ?? []).flatMap(p => { const label = added(p); return label === null ? [] : [[categoryKey(p.purpose), label] as const]; }));
  for (const [key, label] of [...own].sort((x, y) => x[1].localeCompare(y[1]))) out.push({ key, label, side: "Debit", hint: "A payout category your store added. Pick the account it belongs to" });
  if (source.areas.includes("payouts")) {
    for (const v of source.vendors ?? []) out.push({ key: vendorKey(v.id), label: v.name, side: "Debit", hint: "Leave empty to use Vendor payouts", optional: true });
  }
  return out;
}

/** The month's journal entries for one location, and the accounts still missing. */
export function buildJournal(source: QbSource, settings: QbSettings): Journal {
  const a = settings.accounts, code = locationCode(source.location), notes: string[] = [];
  const entries: JournalEntry[] = [];
  const needed = new Set<string>();
  const need = (key: string) => { if (name(a, key) === "") needed.add(key); };
  const memo = (what: string) => `Business Management · ${source.location} · ${what}`;
  const compact = (date: string) => date.replaceAll("-", "");
  const month = source.from.slice(0, 7);
  const perDay = settings.entry_per === "day";

  // Sales from checked POS day reports. Commission days carry no gas sales $ (the fuel is the supplier's).
  const counted = (source.days ?? []).filter(d => d.status === "counted");
  const notCounted = (source.days ?? []).filter(d => d.status !== "counted" && d.status !== "before" && d.status !== "later");
  if (notCounted.length > 0) notes.push(`${notCounted.length} day${notCounted.length === 1 ? "" : "s"} without a checked POS day report left out of sales.`);
  const salesGroups = perDay ? counted.map(d => ({ key: d.date, date: d.date, days: [d] }))
    : counted.length > 0 ? [{ key: month, date: source.through, days: counted }] : [];
  for (const g of salesGroups) {
    const merch = g.days.reduce((s, d) => s + (d.merch ?? 0), 0), fuel = g.days.reduce((s, d) => s + (d.fuel ?? 0), 0);
    const taxes = g.days.reduce((s, d) => s + (d.taxes ?? 0), 0);
    const what = perDay ? `Sales ${g.date}` : `Sales ${month} (${g.days.length} days)`;
    const lines = [...line("undeposited", merch + fuel + taxes, "Debit", what), ...line("inside_sales", merch, "Credit", "Inside sales"),
      ...line("gas_sales", fuel, "Credit", "Gas sales"), ...line("sales_tax", taxes, "Credit", "Sales tax collected")];
    if (lines.length === 0) continue;
    lines.forEach(l => need(l.key));
    entries.push({ key: `sales:${g.key}`, doc: `${code}-S${compact(g.key)}`, date: g.date, memo: memo(what), lines });
  }

  // Lottery (only when he set a lottery sales account): sales in, money paid out to winners.
  const lottery = source.lottery ?? [];
  if (lottery.length > 0 && name(a, "lottery_sales") !== "") {
    const groups = perDay ? lottery.map(d => ({ key: d.date, date: d.date, days: [d] })) : [{ key: month, date: source.through, days: lottery }];
    for (const g of groups) {
      const sold = g.days.reduce((s, d) => s + (d.lotto ?? 0) + (d.scratch ?? 0), 0), paid = g.days.reduce((s, d) => s + (d.paid ?? 0), 0);
      const what = perDay ? `Lottery ${g.date}` : `Lottery ${month}`;
      const lines = [...line("undeposited", sold - paid, "Debit", what), ...line("lottery_sales", sold, "Credit", "Lotto and scratch-offs sold"),
        ...line("lottery_paid", paid, "Debit", "Lottery paid out")];
      if (lines.length === 0) continue;
      lines.forEach(l => need(l.key));
      entries.push({ key: `lottery:${g.key}`, doc: `${code}-L${compact(g.key)}`, date: g.date, memo: memo(what), lines });
    }
  } else if (lottery.length > 0) notes.push("Lottery left out: no lottery sales account (leave it empty if lottery is already in your POS sales).");

  // Till over / short (only when he set its account).
  const tills = source.tills ?? [];
  if (tills.length > 0 && name(a, "over_short") !== "") {
    const groups = perDay ? tills.map(d => ({ key: d.date, date: d.date, cents: d.cents })) : [{ key: month, date: source.through, cents: tills.reduce((s, d) => s + d.cents, 0) }];
    for (const g of groups) {
      const what = perDay ? `Till over/short ${g.date}` : `Till over/short ${month}`;
      const lines = [...line("undeposited", g.cents, "Debit", what), ...line("over_short", g.cents, "Credit", g.cents >= 0 ? "Tills over" : "Tills short")];
      if (lines.length === 0) continue;
      lines.forEach(l => need(l.key));
      entries.push({ key: `tills:${g.key}`, doc: `${code}-O${compact(g.key)}`, date: g.date, memo: memo(what), lines });
    }
  }

  // Gas commission for the month (commission stations): gallons sold × commission per gallon.
  const commission = (source.commission ?? []).filter(c => c.cents !== null && c.cents !== 0);
  if ((source.commission ?? []).some(c => c.cents === null)) notes.push("Gas commission left out for gallons with no commission per gallon set.");
  if (commission.length > 0) {
    const total = commission.reduce((s, c) => s + (c.cents ?? 0), 0);
    const lines = [...line("commission_receivable", total, "Debit", `Gas commission ${month}`),
      ...commission.flatMap(c => line("commission_income", c.cents ?? 0, "Credit",
        `${c.product}: ${(c.gallons / 1000).toLocaleString("en-US", { maximumFractionDigits: 3 })} gal × $${((c.rate_e4 ?? 0) / 10000).toFixed(4)}`))];
    lines.forEach(l => need(l.key));
    entries.push({ key: `commission:${month}`, doc: `${code}-C${compact(month)}`, date: source.through, memo: memo(`Gas commission ${month}`), lines });
  }

  // Fuel delivery invoices (stations that buy and sell): fuel and taxes, paid from his bank account.
  const missing = (source.deliveries ?? []).filter(d => d.cost === "missing").length;
  if (missing > 0) notes.push(`${missing} fuel deliver${missing === 1 ? "y" : "ies"} still without the invoice cost left out.`);
  for (const d of (source.deliveries ?? []).filter(x => x.cost === "saved")) {
    const fuel = d.fuel_cents ?? 0, tax = d.tax_cents ?? 0;
    const what = ["Fuel", d.supplier, d.invoice_number ? `invoice ${d.invoice_number}` : null].filter(Boolean).join(" · ");
    const lines = [...line("fuel_cost", fuel, "Debit", what), ...line("fuel_taxes", tax, "Debit", "Fuel taxes and fees"),
      ...line("fuel_paid_from", fuel + tax, "Credit", what)];
    if (lines.length === 0) continue;
    lines.forEach(l => need(l.key));
    entries.push({ key: `fuel:${d.record_id}`, doc: `${code}-F${d.record_id.replaceAll("-", "").slice(0, 8)}`, date: d.date, memo: memo(what), lines });
  }

  // Payouts: vendor (his account for that vendor, else Vendor payouts), employee pay or owner expense; cash or check.
  if (source.payroll_left_out === true) notes.push("Employee pay payouts are not shown: your access does not include Employee pay. Ask the owner to turn it on before importing this month.");
  for (const p of source.payouts ?? []) {
    const role = debitRole(p), debitKey = role === "vendor_payouts" && p.vendor_id && name(a, vendorKey(p.vendor_id)) !== "" ? vendorKey(p.vendor_id) : role;
    const paidTo = p.purpose === "Payroll" ? `Employee pay${p.payee ? ` · ${p.payee}` : ""}` : p.purpose === "Owner Expense" ? "Owner expense"
      : added(p) ?? p.vendor_name ?? p.other_name ?? "Vendor";
    const what = [paidTo, p.invoice_number ? `invoice ${p.invoice_number}` : null, p.check_number ? `check ${p.check_number}` : null, p.note].filter(Boolean).join(" · ");
    const lines = [...line(debitKey, p.cents, "Debit", what), ...line(p.method === "Check" ? "paid_check" : "paid_cash", p.cents, "Credit", what)];
    if (lines.length === 0) continue;
    lines.forEach(l => need(l.key));
    entries.push({ key: `payout:${p.record_id}`, doc: `${code}-P${p.record_id.replaceAll("-", "").slice(0, 8)}`, date: p.date, memo: memo(what.slice(0, 200)), lines });
  }

  for (const e of entries) {
    const dr = e.lines.filter(l => l.posting === "Debit").reduce((s, l) => s + l.cents, 0), cr = e.lines.filter(l => l.posting === "Credit").reduce((s, l) => s + l.cents, 0);
    if (dr !== cr) throw new Error(`Journal entry ${e.doc} does not balance.`);
  }
  const vendorNames = new Map([...(source.vendors ?? []).map(v => [vendorKey(v.id), v.name] as const),
    ...(source.payouts ?? []).flatMap(p => { const label = added(p); return label === null ? [] : [[categoryKey(p.purpose), label] as const]; })]);
  return { entries, needed: [...needed].map(key => ({ key, label: labels.get(key) ?? vendorNames.get(key) ?? key })), notes };
}

/** An entry with the account names it used, as kept for a file or compared before sending. */
export interface ResolvedLine { readonly account: string; readonly accountId: string | null; readonly posting: Posting; readonly cents: number; readonly description: string }
export interface ResolvedEntry { readonly key: string; readonly doc: string; readonly date: string; readonly memo: string; readonly lines: readonly ResolvedLine[] }

export function resolveEntries(entries: readonly JournalEntry[], account: (key: string) => { readonly name: string; readonly id: string | null }): ResolvedEntry[] {
  return entries.map(e => ({ ...e, lines: e.lines.map(l => { const x = account(l.key); return { account: x.name, accountId: x.id, posting: l.posting, cents: l.cents, description: l.description }; }) }));
}

/** A fingerprint of what an entry says, to send only what changed. */
export function entryHash(e: ResolvedEntry): string {
  return createHash("sha256").update(JSON.stringify([e.doc, e.date, e.memo, e.lines.map(l => [l.account, l.accountId, l.posting, l.cents, l.description])])).digest("hex");
}

/**
 * "The change only" for a file: each entry that changed or went away since the last file is reversed (same date,
 * number + "R"), and each new or changed entry comes again (number + "B"), so importing it fixes the books.
 */
export function changeOnly(previous: Readonly<Record<string, ResolvedEntry>>, current: readonly ResolvedEntry[]): ResolvedEntry[] {
  const out: ResolvedEntry[] = [], now = new Map(current.map(e => [e.key, e]));
  for (const [key, old] of Object.entries(previous)) {
    const next = now.get(key);
    if (next !== undefined && entryHash(next) === entryHash(old)) continue;
    out.push({ ...old, key: `${key}:R`, doc: `${old.doc}R`.slice(0, 21), memo: `Reverses ${old.doc} · ${old.memo}`.slice(0, 4000),
      lines: old.lines.map(l => ({ ...l, posting: l.posting === "Debit" ? "Credit" : "Debit" })) });
  }
  for (const e of current) {
    const old = previous[e.key];
    if (old !== undefined && entryHash(old) === entryHash(e)) continue;
    out.push(old === undefined ? e : { ...e, doc: `${e.doc}B`.slice(0, 21), memo: `Replaces ${e.doc} · ${e.memo}`.slice(0, 4000) });
  }
  return out;
}

const csvCell = (v: string) => {
  const safe = /^[=+\-@\t\r]/u.test(v) ? `'${v}` : v;
  return /[",\n\r]/u.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};
const usDate = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
const amount = (cents: number) => (cents / 100).toFixed(2);

/**
 * The QuickBooks Online journal-entry import file: Journal No, Journal Date (MM/DD/YYYY), Account Name, Debits,
 * Credits, Description. Imported in QuickBooks Online: Settings → Import data → Journal entries.
 */
export function journalCsv(entries: readonly ResolvedEntry[]): string {
  const rows = [["Journal No", "Journal Date", "Account Name", "Debits", "Credits", "Description", "Memo"]];
  for (const e of entries) for (const l of e.lines) {
    rows.push([e.doc, usDate(e.date), l.account, l.posting === "Debit" ? amount(l.cents) : "", l.posting === "Credit" ? amount(l.cents) : "", l.description, e.memo]);
  }
  return `﻿${rows.map(r => r.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

/** Total money in a set of entries (debits), for counts on the page. */
export function journalTotal(entries: readonly { readonly lines: readonly { readonly posting: Posting; readonly cents: number }[] }[]): string {
  return usd(entries.reduce((s, e) => s + e.lines.filter(l => l.posting === "Debit").reduce((x, l) => x + l.cents, 0), 0));
}
