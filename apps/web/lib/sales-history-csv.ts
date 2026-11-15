import type { SalesHistoryRowInput } from "@bm/database";

/**
 * Past sales CSV (owner, 15 Nov 2026). One row per location per day; a monthly total uses the first day of the month
 * and "month" in the period column. Dollars are plain numbers (3120.45); gallons are whole numbers. An empty cell is
 * "not known", never zero.
 */
export const SALES_HISTORY_COLUMNS = ["date", "location", "inside_sales", "gas_sales", "gal_regular", "gal_mid", "gal_premium", "gal_diesel", "period"] as const;
export const SALES_HISTORY_TEMPLATE = [
  SALES_HISTORY_COLUMNS.join(","),
  "2025-11-01,Station 1,3120.45,8410.20,1820,310,420,290,day",
  "2025-11-01,Station 2,1980.00,,1240,,260,,day",
  "2025-10-01,Station 1,94210.00,251800.00,54200,9100,12800,8700,month"
].join("\r\n") + "\r\n";
export interface SalesHistoryProblem { readonly row: number; readonly message: string }
export interface SalesHistoryCheck {
  readonly rows: readonly SalesHistoryRowInput[]; readonly problems: readonly SalesHistoryProblem[];
  readonly from: string | null; readonly through: string | null; readonly locations: number; readonly read: number;
}

/** Splits CSV text into rows of cells (quotes, commas and line breaks inside quotes). */
export function csvRows(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = "", quoted = false;
  const source = text.replace(/^﻿/u, "");
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') { cell += '"'; index++; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { row.push(cell); cell = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[index + 1] === "\n") index++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += char;
  }
  if (cell !== "" || row.length > 0) { row.push(cell); rows.push(row); }
  return rows.filter((item) => item.some((value) => value.trim() !== ""));
}

const realDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/u.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

export function checkSalesHistory(text: string, locations: readonly { readonly id: string; readonly name: string }[], today: string): SalesHistoryCheck {
  const table = csvRows(text), problems: SalesHistoryProblem[] = [], rows: SalesHistoryRowInput[] = [];
  const header = (table[0] ?? []).map((value) => value.trim().toLowerCase());
  const at = (name: string) => header.indexOf(name);
  if (at("date") < 0 || at("location") < 0) return { rows, problems: [{ row: 1, message: 'The first row must name the columns: date, location, inside_sales, gas_sales, gal_regular, gal_mid, gal_premium, gal_diesel.' }], from: null, through: null, locations: 0, read: 0 };
  const byName = new Map(locations.map((location) => [location.name.trim().toLowerCase(), location.id]));
  const seen = new Set<string>();
  for (const [offset, cells] of table.slice(1).entries()) {
    const line = offset + 2, get = (name: string) => { const index = at(name); return index < 0 ? "" : (cells[index] ?? "").trim(); };
    const date = get("date"), name = get("location"), period = (get("period") || "day").toLowerCase();
    const fail = (message: string) => { problems.push({ row: line, message }); };
    if (!realDate(date)) { fail(`date "${date}" is not a real day (use 2025-11-01)`); continue; }
    if (date >= today) { fail(`date ${date} is not in the past`); continue; }
    const id = byName.get(name.toLowerCase());
    if (id === undefined) { fail(`"${name}" is not one of your locations`); continue; }
    if (period !== "day" && period !== "month") { fail(`period "${period}" must be day or month`); continue; }
    if (period === "month" && !date.endsWith("-01")) { fail("a month total uses the first day of the month"); continue; }
    const dollars = (column: string): number | null | undefined => {
      const value = get(column);
      if (value === "") return null;
      if (!/^\d{1,9}(\.\d{1,2})?$/u.test(value)) { fail(`${column} "${value}" must be a plain number like 3120.45 (no $ or commas)`); return undefined; }
      return Math.round(Number(value) * 100);
    };
    const whole = (column: string): number | null | undefined => {
      const value = get(column);
      if (value === "") return null;
      if (!/^\d{1,8}$/u.test(value)) { fail(`${column} "${value}" must be whole gallons like 1820`); return undefined; }
      return Number(value);
    };
    const values = { inside_cents: dollars("inside_sales"), gas_cents: dollars("gas_sales"), gal_regular: whole("gal_regular"),
      gal_mid: whole("gal_mid"), gal_premium: whole("gal_premium"), gal_diesel: whole("gal_diesel") };
    if (Object.values(values).some((value) => value === undefined)) continue;
    if (Object.values(values).every((value) => value === null)) { fail("the row has no numbers"); continue; }
    const key = `${id}|${period}|${date}`;
    if (seen.has(key)) { fail(`${name} ${date} is in the file twice`); continue; }
    seen.add(key);
    rows.push({ location_id: id, period, date, ...(values as { [K in keyof typeof values]: number | null }) });
  }
  const dates = rows.map((row) => row.date).sort();
  return { rows, problems, from: dates[0] ?? null, through: dates.at(-1) ?? null, locations: new Set(rows.map((row) => row.location_id)).size, read: table.length - 1 };
}
