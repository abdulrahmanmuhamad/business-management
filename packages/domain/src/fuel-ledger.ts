/**
 * Monthly inventory reconciliation per Maryland standards (owner, 13 Nov 2026).
 *   A opening = the previous day's closing (the tank's starting inventory on its first day); waits while that closing is missing.
 *   B delivered = the day's net deliveries.        C sold = the day's sales (+ the Mid grade share when Mid grade has no tank).
 *   D book = A + B − C.   E closing (entered).   F daily gain/loss = E − D.   G cumulative = running total of F this month.
 *   H water = 0 unless the owner or a manager enters it.
 *   J = total of C.   K = total of F.   L = J × 0.01 + 130.
 *   The check fails when |K| > L, or when 7 days in a row are shortages (F < 0) totalling more than 80 gal.
 * Owners and managers may override A, B, C, E and H on any day; D, F and G always follow the formulas.
 * Mid grade without a tank: two thirds of its sales go to Regular, one third to Premium (300 → 200 + 100).
 */
export type FuelProduct = "regular" | "premium" | "diesel" | "mid";
export type MidMode = "none" | "split" | "tank";

export interface LedgerInput {
  readonly today: string;
  readonly settings: { readonly mid_mode: MidMode };
  readonly starts: readonly { readonly product: FuelProduct; readonly start_date: string; readonly opening: number }[];
  readonly days: readonly {
    readonly business_date: string; readonly product: FuelProduct; readonly sold: number | null; readonly closing: number | null;
    readonly water: number | null; readonly opening_override: number | null; readonly delivered_override: number | null; readonly sold_override: number | null;
  }[];
  readonly deliveries: readonly { readonly business_date: string; readonly product: FuelProduct; readonly net: number }[];
}

export interface LedgerRow {
  readonly date: string;
  readonly a: number | null; readonly b: number | null; readonly c: number | null; readonly d: number | null;
  readonly e: number | null; readonly f: number | null; readonly g: number | null; readonly h: number | null;
  /** Cells an owner or manager typed over the calculated value. */
  readonly overridden: readonly ("a" | "b" | "c" | "e" | "h")[];
  readonly state: "before_start" | "future" | "open" | "complete";
}

export interface LedgerMonth {
  readonly product: FuelProduct;
  readonly month: string;
  readonly rows: readonly LedgerRow[];
  readonly totalDelivered: number;
  readonly j: number;
  readonly k: number;
  readonly l: number;
  readonly varianceFailed: boolean;
  readonly shortageRun: boolean;
  readonly started: boolean;
}

export const PRODUCT_LABEL: Readonly<Record<FuelProduct, string>> = { regular: "Regular", premium: "Premium", diesel: "Diesel", mid: "Mid grade" };

/** Mid grade sold without a tank: two thirds to Regular, one third to Premium. */
export function midShare(midSold: number): { readonly regular: number; readonly premium: number } {
  const regular = Math.round((midSold * 2) / 3);
  return { regular, premium: midSold - regular };
}

const DAY = 86_400_000;
export const addDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
export const monthOf = (date: string): string => date.slice(0, 7);
export function monthDays(month: string): readonly string[] {
  const first = `${month}-01`, result: string[] = [];
  for (let date = first; date.startsWith(month); date = addDays(date, 1)) result.push(date);
  return result;
}
export const shiftMonth = (month: string, step: number): string => {
  const [year, index] = month.split("-").map(Number) as [number, number];
  const value = new Date(Date.UTC(year, index - 1 + step, 1));
  return value.toISOString().slice(0, 7);
};
export const monthTitle = (month: string): string =>
  new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", year: "numeric" }).format(new Date(`${month}-01T00:00:00Z`));

/** C for one tank on one day: its own sales plus the Mid grade share. Null while the own sales are missing. */
export function soldForTank(input: LedgerInput, product: FuelProduct, date: string): number | null {
  const own = input.days.find((day) => day.business_date === date && day.product === product)?.sold ?? null;
  if (own === null) return null;
  if (input.settings.mid_mode !== "split" || (product !== "regular" && product !== "premium")) return own;
  const mid = input.days.find((day) => day.business_date === date && day.product === "mid")?.sold ?? 0;
  return own + midShare(mid)[product];
}

/** The rows of one tank from its start through the end of `month` (only `month` is returned). */
export function ledgerMonth(input: LedgerInput, product: FuelProduct, month: string): LedgerMonth {
  const start = input.starts.find((item) => item.product === product);
  const days = monthDays(month);
  const empty = (date: string, state: LedgerRow["state"]): LedgerRow =>
    ({ date, a: null, b: null, c: null, d: null, e: null, f: null, g: null, h: null, overridden: [], state });
  if (start === undefined) {
    return { product, month, rows: days.map((date) => empty(date, "before_start")), totalDelivered: 0, j: 0, k: 0, l: 130,
      varianceFailed: false, shortageRun: false, started: false };
  }
  const byDay = new Map(input.days.filter((day) => day.product === product).map((day) => [day.business_date, day]));
  const delivered = new Map<string, number>();
  for (const item of input.deliveries) if (item.product === product) delivered.set(item.business_date, (delivered.get(item.business_date) ?? 0) + item.net);

  const rows: LedgerRow[] = [];
  const monthStart = days[0] ?? `${month}-01`, monthEnd = days[days.length - 1] ?? monthStart;
  let previousClosing: number | null = null, cumulative = 0;
  for (let date = start.start_date; date <= monthEnd; date = addDays(date, 1)) {
    if (date > input.today) break;
    const day = byDay.get(date), overridden: ("a" | "b" | "c" | "e" | "h")[] = [];
    let a: number | null = date === start.start_date ? start.opening : previousClosing;
    if (day?.opening_override != null) { a = day.opening_override; overridden.push("a"); }
    let b: number | null = delivered.get(date) ?? 0;
    if (day?.delivered_override != null) { b = day.delivered_override; overridden.push("b"); }
    let c = soldForTank(input, product, date);
    if (day?.sold_override != null) { c = day.sold_override; overridden.push("c"); }
    const e = day?.closing ?? null;
    const d = a !== null && b !== null && c !== null ? a + b - c : null;
    const f = d !== null && e !== null ? e - d : null;
    let h: number | null = day?.water ?? 0;
    if (day?.water != null && day.water !== 0) overridden.push("h");
    if (date < monthStart) { previousClosing = e; continue; }
    if (f !== null) cumulative += f;
    if (e === null) h = day?.water ?? null;
    rows.push({ date, a, b, c, d, e, f, g: f === null ? null : cumulative, h, overridden, state: e === null ? "open" : "complete" });
    previousClosing = e;
  }
  const filled = new Map(rows.map((row) => [row.date, row]));
  const allRows = days.map((date) => filled.get(date) ?? empty(date, date < start.start_date ? "before_start" : "future"));
  const j = allRows.reduce((sum, row) => sum + (row.c ?? 0), 0);
  const k = allRows.reduce((sum, row) => sum + (row.f ?? 0), 0);
  const totalDelivered = allRows.reduce((sum, row) => sum + (row.b ?? 0), 0);
  const l = Math.round(j * 0.01 + 130);
  return { product, month, rows: allRows, totalDelivered, j, k, l, varianceFailed: Math.abs(k) > l, shortageRun: hasShortageRun(allRows), started: true };
}

/** 7 days in a row with a shortage (F < 0) whose shortages add up to more than 80 gal. */
export function hasShortageRun(rows: readonly Pick<LedgerRow, "f">[]): boolean {
  for (let first = 0; first + 7 <= rows.length; first += 1) {
    const window = rows.slice(first, first + 7);
    if (window.every((row) => row.f !== null && row.f < 0) && window.reduce((sum, row) => sum + Math.abs(row.f ?? 0), 0) > 80) return true;
  }
  return false;
}

/** Tank level on a day: opening plus that day's deliveries (until live levels are connected). */
export function tankNow(input: LedgerInput, product: FuelProduct, date: string): { readonly opening: number | null; readonly delivered: number; readonly now: number | null } {
  const month = ledgerMonth(input, product, monthOf(date));
  const row = month.rows.find((item) => item.date === date);
  const opening = row?.a ?? null, delivered = row?.b ?? 0;
  return { opening, delivered, now: opening === null ? null : opening + delivered };
}

export const gallons = (value: number | null | undefined): string => value === null || value === undefined ? "" : value.toLocaleString("en-US");
export const signed = (value: number | null): string => value === null ? "" : `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toLocaleString("en-US")}`;

/** Whole gallons typed by a person: digits with optional thousands commas. */
export function parseGallons(text: string): number | null | undefined {
  const value = text.trim().replaceAll(",", "");
  if (value === "") return null;
  if (!/^\d{1,7}$/u.test(value)) return undefined;
  const number = Number(value);
  return number <= 1_000_000 ? number : undefined;
}
