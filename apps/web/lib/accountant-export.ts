import ExcelJS from "exceljs";
import type { AccountantFuel, AccountantPayouts, AccountantSales, AccountantSummary } from "@bm/database";
import { gradeName, grades, summaryGroups } from "./accountant-view";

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

const kindText = (p: AccountantPayouts["items"][number]) => p.purpose === "Vendor" ? (p.other ? "Vendor · Other" : "Vendor") : p.purpose === "Payroll" ? "Employee pay" : "Owner expense";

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
