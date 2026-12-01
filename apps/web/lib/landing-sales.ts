import { readFuelLedgerSummary, readLandingLocationInfo, readPosRange, readSalesHistory, readSalesHistoryFirst, type DatabasePool, type FuelLedgerData, type PosRangeDay, type SalesHistoryRow } from "@bm/database";
import { addDays } from "./fuel-ledger";

/**
 * The landing page's sales chart (owner, 15 Nov 2026).
 *  - Gallons come from the Fuel page (each day's sold gallons per grade).
 *  - Total sales $, inside sales $ and gas sales $ come from the POS day reports (owner, 18 Nov 2026): only numbers that
 *    were checked (saved, or fixed by a manager or owner) count.
 *  - Uploaded past sales fill days (or months) the system has no number for; the system's own number always wins.
 *  - Zoom: days of a month, months of a year, or every year. Days and months can be compared with the year before.
 */
export type Grain = "day" | "month" | "year";
export type Grade = "regular" | "mid" | "premium" | "diesel";
export const GRADES: readonly Grade[] = ["regular", "mid", "premium", "diesel"];
export interface SalesValue {
  readonly gallons: Readonly<Record<Grade, number | null>> & { readonly total: number | null };
  readonly inside_cents: number | null;
  readonly gas_cents: number | null;
  readonly total_cents: number | null;
}
export interface SalesBucket extends SalesValue { readonly key: string; readonly label: string; readonly uploaded: boolean }
export interface SalesSeries {
  readonly location_id: string; readonly name: string; readonly type: "gas_station" | "restaurant";
  readonly buckets: readonly SalesBucket[]; readonly compare: readonly SalesBucket[] | null;
}
export interface SalesChart {
  readonly grain: Grain; readonly anchor: string; readonly series: readonly SalesSeries[];
  readonly available: { readonly gallons: boolean; readonly gas_dollars: boolean; readonly inside: boolean };
}
export interface DaySource { readonly date: string; readonly gallons: Partial<Record<Grade, number | null>>; readonly inside_cents: number | null; readonly gas_cents: number | null; readonly total_cents: number | null; readonly uploaded: boolean }

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const lastDayOf = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
const yearBack = (date: string) => `${Number(date.slice(0, 4)) - 1}${date.slice(4)}`;
const add = (a: number | null, b: number | null | undefined) => (b === null || b === undefined ? a : (a ?? 0) + b);

/** POS dollars of one day from its checked day report (saved or fixed); nothing for a report not checked yet. */
export function posDay(report: PosRangeDay | undefined): { readonly inside_cents: number | null; readonly gas_cents: number | null; readonly total_cents: number | null } {
  if (report === undefined || report.values === null || (report.review !== "saved" && report.review !== "fixed")) return { inside_cents: null, gas_cents: null, total_cents: null };
  return { inside_cents: report.values.merch_sales, gas_cents: report.values.fuel_sales, total_cents: report.values.total_sales };
}
const both = (a: number | null, b: number | null) => a === null || b === null ? null : a + b;

/** The days of one location: Fuel first, then the uploaded days it does not have. Uploaded months are kept apart. */
export function daySources(fuel: FuelLedgerData | null, history: readonly SalesHistoryRow[], pos: readonly PosRangeDay[] = []): { days: Map<string, DaySource>; months: Map<string, SalesHistoryRow> } {
  const days = new Map<string, DaySource>(), months = new Map<string, SalesHistoryRow>();
  const reports = new Map(pos.map((report) => [report.date, report]));
  for (const row of fuel?.days ?? []) {
    const value = row.sold_override ?? row.sold;
    if (value === null) continue;
    const current = days.get(row.business_date) ?? { date: row.business_date, gallons: {}, ...posDay(reports.get(row.business_date)), uploaded: false };
    days.set(row.business_date, { ...current, gallons: { ...current.gallons, [row.product]: value } });
  }
  for (const report of pos) {
    const dollars = posDay(report);
    if (dollars.total_cents === null || days.has(report.date)) continue;
    days.set(report.date, { date: report.date, gallons: {}, ...dollars, uploaded: false });
  }
  for (const row of history) {
    if (row.period === "month") { months.set(row.date.slice(0, 7), row); continue; }
    const own = days.get(row.date);
    const uploaded = { regular: row.gal_regular, mid: row.gal_mid, premium: row.gal_premium, diesel: row.gal_diesel };
    if (own === undefined) days.set(row.date, { date: row.date, gallons: uploaded, inside_cents: row.inside_cents, gas_cents: row.gas_cents, total_cents: both(row.inside_cents, row.gas_cents), uploaded: true });
    else days.set(row.date, { ...own, inside_cents: own.inside_cents ?? row.inside_cents, gas_cents: own.gas_cents ?? row.gas_cents,
      total_cents: own.total_cents ?? both(row.inside_cents, row.gas_cents) });
  }
  return { days, months };
}

function sum(values: readonly DaySource[], month: SalesHistoryRow | undefined, key: string, label: string): SalesBucket {
  const gallons: Record<Grade, number | null> = { regular: null, mid: null, premium: null, diesel: null };
  let inside: number | null = null, gas: number | null = null, total: number | null = null, uploaded = false;
  for (const day of values) {
    for (const grade of GRADES) gallons[grade] = add(gallons[grade], day.gallons[grade]);
    inside = add(inside, day.inside_cents); gas = add(gas, day.gas_cents); total = add(total, day.total_cents); uploaded ||= day.uploaded;
  }
  if (month !== undefined) {
    // An uploaded month fills only what the days of that month do not have.
    const fill: Record<Grade, number | null> = { regular: month.gal_regular, mid: month.gal_mid, premium: month.gal_premium, diesel: month.gal_diesel };
    for (const grade of GRADES) if (gallons[grade] === null && fill[grade] !== null) { gallons[grade] = fill[grade]; uploaded = true; }
    if (inside === null && month.inside_cents !== null) { inside = month.inside_cents; uploaded = true; }
    if (gas === null && month.gas_cents !== null) { gas = month.gas_cents; uploaded = true; }
    if (total === null && month.inside_cents !== null && month.gas_cents !== null) { total = month.inside_cents + month.gas_cents; uploaded = true; }
  }
  const present = GRADES.map((grade) => gallons[grade]).filter((value): value is number => value !== null);
  return { key, label, uploaded, inside_cents: inside, gas_cents: gas, total_cents: total,
    gallons: { ...gallons, total: present.length === 0 ? null : present.reduce((a, b) => a + b, 0) } };
}

/** The buckets of one location for a grain around an anchor day. */
export function buckets(source: ReturnType<typeof daySources>, grain: Grain, anchor: string, firstYear: number): SalesBucket[] {
  const all = [...source.days.values()];
  const between = (from: string, through: string) => all.filter((day) => day.date >= from && day.date <= through);
  if (grain === "day") {
    const month = anchor.slice(0, 7), last = lastDayOf(month), result: SalesBucket[] = [];
    for (let date = `${month}-01`; date <= last; date = addDays(date, 1)) result.push(sum(between(date, date), undefined, date, String(Number(date.slice(8)))));
    return result;
  }
  if (grain === "month") {
    const year = anchor.slice(0, 4);
    return MONTHS.map((name, index) => {
      const month = `${year}-${String(index + 1).padStart(2, "0")}`;
      return sum(between(`${month}-01`, lastDayOf(month)), source.months.get(month), month, name);
    });
  }
  // Post-#240 audit CP11: a year is the sum of its twelve months as the Months view shows them, so an uploaded month
  // fills only the categories its days do not have, exactly as in that view (a month with daily gallons but no
  // daily dollars still takes the uploaded inside sales).
  const result: SalesBucket[] = [], last = Number(anchor.slice(0, 4));
  for (let year = Math.min(firstYear, last); year <= last; year++) {
    const months = MONTHS.map((name, index) => {
      const month = `${year}-${String(index + 1).padStart(2, "0")}`;
      return sum(between(`${month}-01`, lastDayOf(month)), source.months.get(month), month, name);
    });
    result.push(total(months, String(year)));
  }
  return result;
}

/** One bucket that adds up others, keeping "unknown" (null) apart from zero. */
function total(parts: readonly SalesBucket[], key: string): SalesBucket {
  const gallons: Record<Grade, number | null> = { regular: null, mid: null, premium: null, diesel: null };
  let inside: number | null = null, gas: number | null = null, sales: number | null = null, uploaded = false;
  for (const part of parts) {
    for (const grade of GRADES) gallons[grade] = add(gallons[grade], part.gallons[grade]);
    inside = add(inside, part.inside_cents); gas = add(gas, part.gas_cents); sales = add(sales, part.total_cents); uploaded ||= part.uploaded;
  }
  const present = GRADES.map((grade) => gallons[grade]).filter((value): value is number => value !== null);
  return { key, label: key, uploaded, inside_cents: inside, gas_cents: gas, total_cents: sales,
    gallons: { ...gallons, total: present.length === 0 ? null : present.reduce((a, b) => a + b, 0) } };
}

export function firstYearOf(source: ReturnType<typeof daySources>): number | null {
  const dates = [...source.days.keys(), ...[...source.months.keys()].map((month) => `${month}-01`)].sort();
  return dates[0] === undefined ? null : Number(dates[0].slice(0, 4));
}

export async function salesChart(pool: DatabasePool, input: { readonly sessionId: string; readonly locationIds: readonly string[]; readonly grain: Grain; readonly anchor: string; readonly compare: boolean }): Promise<SalesChart> {
  const series = await Promise.all(input.locationIds.map(async (loc): Promise<SalesSeries | null> => {
    const info = await readLandingLocationInfo(pool, { sessionId: input.sessionId, locationId: loc }).catch(() => null);
    if (info === null) return null;
    const anchor = input.anchor > info.today ? info.today : input.anchor;
    // Post-#252 audit CP12: Years starts at the earliest uploaded history this person may read (accepted rows before
    // 2000 included), and at 2000 otherwise.
    const firstUploaded = input.grain === "year" ? await readSalesHistoryFirst(pool, { sessionId: input.sessionId, locationId: loc }).catch(() => null) : null;
    const yearsFrom = firstUploaded !== null && firstUploaded < "2000-01-01" ? `${firstUploaded.slice(0, 4)}-01-01` : "2000-01-01";
    const from = input.grain === "year" ? yearsFrom : input.grain === "month" ? `${Number(anchor.slice(0, 4)) - 1}-01-01` : `${yearBack(anchor).slice(0, 7)}-01`;
    const [fuel, history, pos] = await Promise.all([
      // Audit PERF-HISTORY-01: only the chart's days, without photos (sold gallons are read per day).
      info.type === "gas_station" ? readFuelLedgerSummary(pool, { sessionId: input.sessionId, locationId: loc, fromDate: from, throughDate: anchor }).catch(() => null) : Promise.resolve(null),
      historyRows(pool, input.sessionId, loc, from, anchor),
      posDays(pool, input.sessionId, loc, from, anchor)
    ]);
    const source = daySources(fuel, history, pos), first = firstYearOf(source) ?? Number(anchor.slice(0, 4));
    const own = buckets(source, input.grain, anchor, first);
    const compare = input.compare && input.grain !== "year" ? buckets(source, input.grain, yearBack(anchor), first) : null;
    return { location_id: loc, name: info.name, type: info.type, buckets: own, compare };
  }));
  return { grain: input.grain, anchor: input.anchor, series: series.filter((item): item is SalesSeries => item !== null),
    available: { gallons: true, gas_dollars: true, inside: true } };
}

// Post-#240 audit CP12: uploaded history is read for the whole range the chart shows (from 2000 for Years), in
// windows the database accepts (at most 4,000 days each), instead of only the last 4,000 days.
export async function historyRows(pool: DatabasePool, sessionId: string, loc: string, from: string, through: string): Promise<SalesHistoryRow[]> {
  const result: SalesHistoryRow[] = [];
  for (let start = from; start <= through; start = addDays(start, 4000)) {
    const end = addDays(start, 3999) < through ? addDays(start, 3999) : through;
    const part = await readSalesHistory(pool, { sessionId, locationId: loc, from: start, through: end }).catch(() => null);
    if (part === null) return result;
    result.push(...part.rows);
  }
  return result;
}

// POS day reports began in Nov 2026; a period is read in windows of at most 400 days.
const POS_START = "2026-11-01";
async function posDays(pool: DatabasePool, sessionId: string, loc: string, from: string, through: string): Promise<PosRangeDay[]> {
  const result: PosRangeDay[] = [];
  for (let start = from < POS_START ? POS_START : from; start <= through; start = addDays(start, 400)) {
    const end = addDays(start, 399) < through ? addDays(start, 399) : through;
    const part = await readPosRange(pool, { sessionId, locationId: loc, from: start, through: end }).catch(() => null);
    if (part === null) return result;
    result.push(...part.days);
  }
  return result;
}
