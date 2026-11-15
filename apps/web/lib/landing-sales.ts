import { readFuelLedger, readLandingLocationInfo, readSalesHistory, type DatabasePool, type FuelLedgerData, type SalesHistoryRow } from "@bm/database";
import { addDays } from "./fuel-ledger";

/**
 * The landing page's sales chart (owner, 15 Nov 2026).
 *  - Gallons come from the Fuel page (each day's sold gallons per grade).
 *  - Inside sales $ and gas sales $ will come from the POS report once it is rebuilt: `posDay` is where it plugs in.
 *    Until then those views say "Coming soon".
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
export interface DaySource { readonly date: string; readonly gallons: Partial<Record<Grade, number | null>>; readonly inside_cents: number | null; readonly gas_cents: number | null; readonly uploaded: boolean }

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const lastDayOf = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
const yearBack = (date: string) => `${Number(date.slice(0, 4)) - 1}${date.slice(4)}`;
const add = (a: number | null, b: number | null | undefined) => (b === null || b === undefined ? a : (a ?? 0) + b);

/** Inside sales $ and gas sales $ for one day, from the POS report. Not built yet: the POS rebuild fills this in. */
export function posDay(): { readonly inside_cents: number | null; readonly gas_cents: number | null } {
  return { inside_cents: null, gas_cents: null };
}

/** The days of one location: Fuel first, then the uploaded days it does not have. Uploaded months are kept apart. */
export function daySources(fuel: FuelLedgerData | null, history: readonly SalesHistoryRow[]): { days: Map<string, DaySource>; months: Map<string, SalesHistoryRow> } {
  const days = new Map<string, DaySource>(), months = new Map<string, SalesHistoryRow>();
  for (const row of fuel?.days ?? []) {
    const value = row.sold_override ?? row.sold;
    if (value === null) continue;
    const current = days.get(row.business_date) ?? { date: row.business_date, gallons: {}, ...posDay(), uploaded: false };
    days.set(row.business_date, { ...current, gallons: { ...current.gallons, [row.product]: value } });
  }
  for (const row of history) {
    if (row.period === "month") { months.set(row.date.slice(0, 7), row); continue; }
    const own = days.get(row.date);
    const uploaded = { regular: row.gal_regular, mid: row.gal_mid, premium: row.gal_premium, diesel: row.gal_diesel };
    if (own === undefined) days.set(row.date, { date: row.date, gallons: uploaded, inside_cents: row.inside_cents, gas_cents: row.gas_cents, uploaded: true });
    else days.set(row.date, { ...own, inside_cents: own.inside_cents ?? row.inside_cents, gas_cents: own.gas_cents ?? row.gas_cents });
  }
  return { days, months };
}

function sum(values: readonly DaySource[], month: SalesHistoryRow | undefined, key: string, label: string): SalesBucket {
  const gallons: Record<Grade, number | null> = { regular: null, mid: null, premium: null, diesel: null };
  let inside: number | null = null, gas: number | null = null, uploaded = false;
  for (const day of values) {
    for (const grade of GRADES) gallons[grade] = add(gallons[grade], day.gallons[grade]);
    inside = add(inside, day.inside_cents); gas = add(gas, day.gas_cents); uploaded ||= day.uploaded;
  }
  if (month !== undefined) {
    // An uploaded month fills only what the days of that month do not have.
    const fill: Record<Grade, number | null> = { regular: month.gal_regular, mid: month.gal_mid, premium: month.gal_premium, diesel: month.gal_diesel };
    for (const grade of GRADES) if (gallons[grade] === null && fill[grade] !== null) { gallons[grade] = fill[grade]; uploaded = true; }
    if (inside === null && month.inside_cents !== null) { inside = month.inside_cents; uploaded = true; }
    if (gas === null && month.gas_cents !== null) { gas = month.gas_cents; uploaded = true; }
  }
  const present = GRADES.map((grade) => gallons[grade]).filter((value): value is number => value !== null);
  return { key, label, uploaded, inside_cents: inside, gas_cents: gas,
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
  const result: SalesBucket[] = [], last = Number(anchor.slice(0, 4));
  for (let year = Math.min(firstYear, last); year <= last; year++) {
    const days = between(`${year}-01-01`, `${year}-12-31`);
    const months = [...source.months.entries()].filter(([month]) => month.startsWith(`${year}-`));
    // Months of the year with no daily numbers take the uploaded month.
    const monthly = months.filter(([month]) => !days.some((day) => day.date.startsWith(month))).map(([, row]) => row);
    const extra: DaySource[] = monthly.map((row) => ({ date: row.date, gallons: { regular: row.gal_regular, mid: row.gal_mid, premium: row.gal_premium, diesel: row.gal_diesel },
      inside_cents: row.inside_cents, gas_cents: row.gas_cents, uploaded: true }));
    result.push(sum([...days, ...extra], undefined, String(year), String(year)));
  }
  return result;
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
    const from = input.grain === "year" ? "2000-01-01" : input.grain === "month" ? `${Number(anchor.slice(0, 4)) - 1}-01-01` : `${yearBack(anchor).slice(0, 7)}-01`;
    const historyFrom = from < addDays(anchor, -4000) ? addDays(anchor, -4000) : from;
    const [fuel, history] = await Promise.all([
      info.type === "gas_station" ? readFuelLedger(pool, { sessionId: input.sessionId, locationId: loc, throughDate: anchor }).catch(() => null) : Promise.resolve(null),
      readSalesHistory(pool, { sessionId: input.sessionId, locationId: loc, from: historyFrom, through: anchor }).catch(() => ({ rows: [] }))
    ]);
    const source = daySources(fuel, history.rows), first = firstYearOf(source) ?? Number(anchor.slice(0, 4));
    const own = buckets(source, input.grain, anchor, first);
    const compare = input.compare && input.grain !== "year" ? buckets(source, input.grain, yearBack(anchor), first) : null;
    return { location_id: loc, name: info.name, type: info.type, buckets: own, compare };
  }));
  return { grain: input.grain, anchor: input.anchor, series: series.filter((item): item is SalesSeries => item !== null),
    available: { gallons: true, gas_dollars: false, inside: false } };
}
