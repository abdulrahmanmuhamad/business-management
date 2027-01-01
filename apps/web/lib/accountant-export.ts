import ExcelJS from "exceljs";
import type { AccountantCash, AccountantFuel, AccountantLottery, AccountantPay, AccountantPayouts, AccountantSales, AccountantSummary } from "@bm/database";
import { cashMoveName, gradeName, grades, overShort, paymentFor, summaryGroups } from "./accountant-view";

/**
 * The accountant's Excel files (owner, 20 Nov 2026; canvas "Exports"). Money is written as dollars with a $ format,
 * gallons as numbers, dates as text (YYYY-MM-DD). Text is always text: nothing typed by a person is run as a formula.
 */
export type Cell = string | number | null;
export interface Sheet {
  readonly name: string; readonly title: string; readonly headers: readonly string[];
  readonly kinds: readonly ("text" | "money" | "number" | "rate")[]; readonly rows: readonly (readonly Cell[])[];
  /** A number format per row instead of per column (the Summary mixes money and gallons). */
  readonly rowKinds?: readonly ("text" | "money" | "number")[];
  /** Index of the column with the location, when the sheet can be split per location. */
  readonly locationColumn?: number;
}

const dollars = (cents: number | null | undefined) => cents === null || cents === undefined ? null : cents / 100;

export function summarySheet(s: AccountantSummary, label: string): Sheet {
  const rows: Cell[][] = [], rowKinds: ("text" | "money" | "number")[] = [];
  for (const g of summaryGroups(s)) {
    rows.push([g.title, ...s.locations.map(() => null), null]); rowKinds.push("text");
    for (const r of g.rows) {
      const money = r.kind === "money" || r.kind === "signed";
      const value = (v: number | null) => v === null ? null : money ? v / 100 : v;
      rows.push([`  ${r.label}${r.marks.some(Boolean) ? " (incomplete)" : ""}`, ...r.cells.map(value), value(r.total)]);
      rowKinds.push(money ? "money" : "number");
    }
  }
  return { name: "Summary", title: `Summary · ${label}`, headers: [label, ...s.locations.map(l => l.name), "Total"],
    kinds: ["text", ...s.locations.map(() => "money" as const), "money"], rows, rowKinds };
}

export function salesSheet(d: AccountantSales, label: string): Sheet {
  const name = new Map(d.locations.map(l => [l.id, l.name]));
  const status = { counted: "Counted", waiting: "Waiting for a check", missing: "No POS day report", later: "Not over yet", before: "Before POS reports" } as const;
  return { name: "Daily sales", title: `Daily sales · ${label}`, locationColumn: 1,
    headers: ["Date", "Location", "How we earn from gas", "Inside sales", "Gas sales", "Gas commission", "Sales tax", "Total", "Status"],
    kinds: ["text", "text", "text", "money", "money", "money", "money", "money", "text"],
    rows: d.days.filter(x => x.status !== "before").map(x => [x.date, name.get(x.location_id) ?? "", x.model === "commission" ? "Commission" : "Buy and sell",
      dollars(x.inside), dollars(x.gas), dollars(x.commission), dollars(x.taxes),
      x.status === "counted" ? ((x.inside ?? 0) + (x.gas ?? 0) + (x.commission ?? 0) + (x.taxes ?? 0)) / 100 : null, status[x.status]]) };
}

export function fuelSheets(f: AccountantFuel, label: string): Sheet[] {
  const name = new Map(f.locations.map(l => [l.id, l.name]));
  const out: Sheet[] = [{ name: "Fuel gallons", title: `Gallons sold · ${label}`, locationColumn: 0,
    headers: ["Station", ...grades.map(g => gradeName[g]), "Total", ...(f.sales_allowed ? ["Gas sales (buy & sell days)"] : [])],
    kinds: ["text", "number", "number", "number", "number", "number", ...(f.sales_allowed ? ["money" as const] : [])],
    rows: f.stations.map(s => [name.get(s.location_id) ?? "", ...grades.map(g => s.gallons[g] ?? 0), grades.reduce((n, g) => n + (s.gallons[g] ?? 0), 0),
      ...(f.sales_allowed ? [dollars(s.gas_sales)] : [])]) }];
  out.push({ name: "Deliveries", title: `Fuel deliveries and invoice cost · ${label}`, locationColumn: 1,
    headers: ["Date", "Station", "Supplier", "Invoice", "Due", ...grades.map(g => `${gradeName[g]} gal`), "Fuel", "Fuel taxes", "Fuel bought", "Cost"],
    kinds: ["text", "text", "text", "text", "text", "number", "number", "number", "number", "money", "money", "money", "text"],
    rows: f.deliveries.map(d => [d.date, name.get(d.location_id) ?? "", d.supplier, d.invoice_number, d.due_date, ...grades.map(g => d.gallons[g] ?? null),
      dollars(d.fuel_cents), dollars(d.tax_cents), dollars(d.total_cents), d.cost === "saved" ? "Saved" : "Cost missing"]) });
  out.push({ name: "Invoice lines", title: `Invoice lines · ${label}`, locationColumn: 1,
    headers: ["Date", "Station", "Invoice", "Line", "Gallons", "Price / gal", "Amount"], kinds: ["text", "text", "text", "text", "number", "rate", "money"],
    rows: f.deliveries.flatMap(d => (d.lines ?? []).map(l => [d.date, name.get(d.location_id) ?? "", d.invoice_number,
      l.kind === "fuel" ? gradeName[l.product ?? "regular"] : l.label ?? "Tax", l.gallons_e3 === undefined ? null : l.gallons_e3 / 1000,
      l.price_e6 === undefined ? null : l.price_e6 / 1_000_000, dollars(l.amount_cents)])) });
  if (f.stations.some(s => s.commission.length > 0)) out.push({ name: "Commission", title: `Commission revenue · ${label}`, locationColumn: 0,
    headers: ["Station", "Grade", "From", "Through", "Gallons sold", "Commission / gal", "Net revenue"], kinds: ["text", "text", "text", "text", "number", "rate", "money"],
    rows: f.stations.flatMap(s => s.commission.map(k => [name.get(s.location_id) ?? "", gradeName[k.product], k.first_day, k.last_day, k.gallons,
      k.rate_e4 === null ? null : k.rate_e4 / 10000, dollars(k.cents)])) });
  return out;
}

const kindText = (p: AccountantPayouts["items"][number]) => p.purpose === "Vendor" ? (p.other ? "Vendor · Other" : "Vendor") : p.purpose === "Payroll" ? "Employee pay" : p.purpose === "Owner Expense" ? "Owner expense" : p.category_name ?? "Other";

export function payoutsSheet(p: AccountantPayouts, label: string): Sheet {
  const name = new Map(p.locations.map(l => [l.id, l.name]));
  return { name: "Payouts", title: `Payouts · ${label}`, locationColumn: 1,
    headers: ["Date", "Location", "Paid to", "Kind", "Note", "Invoice", "Paid by", "Check #", "Amount", "Recorded by", "Receipt photos", "Changed after the month closed"],
    kinds: ["text", "text", "text", "text", "text", "text", "text", "text", "money", "text", "number", "text"],
    rows: p.items.map(x => [x.date, name.get(x.location_id) ?? "", x.paid_to, kindText(x), x.note, x.invoice_number, x.method, x.check_number, dollars(x.amount_cents),
      x.recorded_by, p.photos_allowed ? x.photos.length : null,
      x.change ? `${x.change.when}: ${x.change.before} → ${x.change.after}${x.change.why ? ` (${x.change.why})` : ""}` : null]) };
}

export function vendorsSheet(p: AccountantPayouts): Sheet {
  return { name: "Paid per vendor", title: `Paid per vendor · ${p.year} so far (for 1099s)`,
    headers: ["Vendor", "In the vendor list", "Payouts", "Paid"], kinds: ["text", "text", "number", "money"],
    rows: p.vendors_year.map(v => [v.name, v.other ? "No (typed as Other)" : "Yes", v.payouts, dollars(v.cents)]) };
}

const hours = (seconds: number) => Math.round(seconds / 36) / 100;

/** Employee pay: totals per person (the rate only when the owner allows it) and every payment. */
export function paySheets(p: AccountantPay, label: string): Sheet[] {
  const name = new Map(p.locations.map(l => [l.id, l.name]));
  return [{ name: "Employee pay", title: `Employee pay · ${label}`, locationColumn: 1,
    headers: ["Person", "Location", "Paid hours", "Overtime hours", ...(p.show_rates ? ["Rate / hour"] : []), "Amount due", "Paid", "Remaining", "Note"],
    kinds: ["text", "text", "number", "number", ...(p.show_rates ? ["money" as const] : []), "money", "money", "money", "text"],
    rows: p.people.map(x => [x.name, name.get(x.location_id) ?? "", hours(x.paid_seconds), hours(x.overtime_seconds),
      ...(p.show_rates ? [x.rate === null ? null : Number(x.rate)] : []), dollars(x.earned), dollars(x.paid), dollars(x.earned - x.paid), x.rate_missing ? "Days with no pay rate set" : null]) },
  { name: "Pay payments", title: `Employee pay payments · ${label}`, locationColumn: 1,
    headers: ["Date", "Location", "Person", "For", "Paid by", "Check #", "Amount"], kinds: ["text", "text", "text", "text", "text", "text", "money"],
    rows: p.payments.map(x => [x.date, name.get(x.location_id) ?? "", x.name, paymentFor(x), x.method, x.check_number, dollars(x.amount)]) }];
}

/** Cash & bank: safe drops by kind, PNC days, short or over tills, money moved. */
export function cashSheets(c: AccountantCash, label: string): Sheet[] {
  const name = new Map(c.locations.map(l => [l.id, l.name]));
  return [{ name: "Safe drops", title: `Safe drops · ${label}`, locationColumn: 0, headers: ["Location", "Kind", "Drops", "Amount"], kinds: ["text", "text", "number", "money"],
    rows: c.drops.map(d => [name.get(d.location_id) ?? "", d.kind, d.count, dollars(d.cents)]) },
  { name: "PNC deposits", title: `PNC: safe drops and deposits · ${label}`, locationColumn: 1,
    headers: ["PNC day", "Location", "Into the PNC safe", "Deposit (receipt)", "Receipt #", "Difference", "Note"],
    kinds: ["text", "text", "money", "money", "text", "money", "text"],
    rows: c.pnc_days.map(d => [d.date, name.get(d.location_id) ?? "", dollars(d.drops), dollars(d.deposit), d.report_number, dollars(d.difference), d.deposit === null ? d.open ? "Day not over" : "No receipt" : d.reason]) },
  { name: "Tills over short", title: `Tills short or over · ${label}`, locationColumn: 1,
    headers: ["Date", "Location", "Shift", "Register", "Sent by", "Over / short"], kinds: ["text", "text", "text", "number", "text", "money"],
    rows: c.tills.map(t => [t.date, name.get(t.location_id) ?? "", t.shift, t.register, t.cashier, dollars(t.short_over)]) },
  { name: "Money moved", title: `Money moved · ${label}`, locationColumn: 1,
    headers: ["Date", "Location", "What", "From", "To", "Amount (+ in, − out)", "By", "Note", "Undone"],
    kinds: ["text", "text", "text", "text", "text", "money", "text", "text", "text"],
    rows: c.movements.map(m => [m.date, name.get(m.location_id) ?? "", cashMoveName(m), m.from.text, m.to.text,
      dollars(m.side === "inside" ? m.cents : m.side === "in" ? m.cents : -m.cents), m.by, m.note, m.state === "undone" ? m.undo_reason ?? "Undone" : null]) }];
}

/** Lottery & EBT: each day (register, actual, over / short = actual − register) and scratch-offs per game. */
export function lotterySheets(l: AccountantLottery, label: string): Sheet[] {
  const name = new Map(l.locations.map(x => [x.id, x.name]));
  return [{ name: "Lottery & EBT", title: `Lottery & EBT · ${label}`, locationColumn: 1,
    headers: ["Date", "Location", "Lotto register", "Lotto actual", "Lotto over / short", "Scratch-off register", "Scratch-off actual", "Scratch-off over / short",
      "Paid out register", "Paid out actual", "Paid out over / short", "EBT", "Note"],
    kinds: ["text", "text", "money", "money", "money", "money", "money", "money", "money", "money", "money", "money", "text"],
    rows: l.days.map(d => [d.date, name.get(d.location_id) ?? "", dollars(d.lotto_register), dollars(d.lotto_actual), dollars(overShort(d.lotto_register, d.lotto_actual)),
      dollars(d.scratch_register), dollars(d.scratch_actual), dollars(overShort(d.scratch_register, d.scratch_actual)),
      dollars(d.payout_register), dollars(d.payout_actual), dollars(overShort(d.payout_register, d.payout_actual)), dollars(d.ebt),
      !d.entered ? "Not entered" : d.scratch_missing > 0 ? `${d.scratch_missing} scratch-off closing(s) missing` : null]) },
  { name: "Scratch-offs", title: `Scratch-offs sold by game · ${label}`, locationColumn: 0,
    headers: ["Location", "Game", "Ticket", "Tickets sold", "Amount"], kinds: ["text", "text", "money", "number", "money"],
    rows: l.games.map(g => [name.get(g.location_id) ?? "", g.game, dollars(g.ticket), g.tickets, dollars(g.cents)]) }];
}

/** One sheet per location for sheets that list rows by location. */
export function splitByLocation(sheets: readonly Sheet[]): Sheet[] {
  return sheets.flatMap(s => {
    const col = s.locationColumn;
    if (col === undefined) return [s];
    const places = [...new Set(s.rows.map(r => String(r[col] ?? "")))];
    if (places.length <= 1) return [s];
    return [s, ...places.map(place => ({ ...s, name: `${s.name} · ${place}`, title: `${s.title} · ${place}`, rows: s.rows.filter(r => String(r[col] ?? "") === place) }))];
  });
}

const sheetName = (name: string, used: Set<string>) => {
  let base = name.replace(/[\\/?*[\]:]/gu, " ").slice(0, 31).trim() || "Sheet", n = 2, out = base;
  while (used.has(out.toLowerCase())) { const suffix = ` ${n++}`; out = base.slice(0, 31 - suffix.length) + suffix; }
  used.add(out.toLowerCase()); base = out;
  return base;
};

export async function workbook(sheets: readonly Sheet[]): Promise<Buffer> {
  const book = new ExcelJS.Workbook(); book.creator = "Business Management";
  const used = new Set<string>();
  for (const s of sheets) {
    const sheet = book.addWorksheet(sheetName(s.name, used), { views: [{ state: "frozen", ySplit: 3 }] });
    sheet.addRow([s.title]).font = { bold: true, size: 14 };
    sheet.addRow([]);
    sheet.addRow([...s.headers]).font = { bold: true };
    for (const [rowIndex, r] of s.rows.entries()) {
      const added = sheet.addRow([...r]);
      added.eachCell({ includeEmpty: false }, (cell, index) => {
        const kind = index > 1 && s.rowKinds?.[rowIndex] ? s.rowKinds[rowIndex] : s.kinds[index - 1] ?? "text";
        if (typeof cell.value !== "number") { cell.numFmt = "@"; return; }
        cell.numFmt = kind === "money" ? '"$"#,##0.00;[Red]-"$"#,##0.00' : kind === "rate" ? '"$"0.0000' : "#,##0.###";
      });
      if (typeof r[0] === "string" && r.slice(1).every(c => c === null)) added.font = { bold: true };
    }
    sheet.columns.forEach((column, index) => { column.width = index === 0 ? 30 : 18; });
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}

/** A sheet as CSV; a cell that starts like a formula gets a leading apostrophe. */
export function csv(sheet: Sheet): string {
  const esc = (c: Cell) => {
    if (c === null) return "";
    let t = typeof c === "number" ? String(c) : c;
    if (typeof c === "string" && /^[=+\-@\t\r]/u.test(t)) t = `'${t}`;
    return /[",\n\r]/u.test(t) ? `"${t.replaceAll("\"", "\"\"")}"` : t;
  };
  return [sheet.headers, ...sheet.rows].map(r => r.map(esc).join(",")).join("\r\n") + "\r\n";
}
