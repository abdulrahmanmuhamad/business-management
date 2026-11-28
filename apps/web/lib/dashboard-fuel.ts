import { readEbtDay, readFuelLedgerSummary, readPncMonth, type DatabasePool } from "@bm/database";
import { addDays, ledgerMonth, monthOf, PRODUCT_LABEL, type FuelProduct } from "./fuel-ledger";

/**
 * The Fuel card on the Dashboard comes from the Fuel page's monthly table (owner, 13 Nov 2026): for each tank, the
 * day's gain/loss, the month so far (K) against what is allowed (L), and whether the closing was entered.
 * The older worksheet readings are no longer shown anywhere.
 */
export interface FuelCardItem {
  readonly product: FuelProduct;
  readonly label: string;
  readonly date: string;
  readonly closing_entered: boolean;
  readonly daily: number | null;
  readonly k: number;
  readonly l: number;
  readonly check: "ok" | "over_limit" | "shortage_run";
}
export interface FuelCard {
  readonly state: "complete" | "incomplete" | "missing" | "unavailable";
  readonly date?: string;
  readonly items?: readonly FuelCardItem[];
  readonly reason?: string;
}

type Dashboardish = { readonly type?: unknown; readonly location_id?: unknown; readonly business_date?: unknown; readonly completeness?: unknown } & Record<string, unknown>;

export async function ledgerFuelCard(pool: DatabasePool, sessionId: string, locationId: string, businessDate: string): Promise<FuelCard> {
  try {
    // Audit PERF-HISTORY-01: the month shown (from the day before it) instead of all history and photos.
    const data = await readFuelLedgerSummary(pool, { sessionId, locationId, fromDate: addDays(`${monthOf(addDays(businessDate, -1))}-01`, -1), throughDate: businessDate });
    const tanks = data.tank_products.filter((product) => data.starts.some((start) => start.product === product));
    if (tanks.length === 0) return { state: "missing", reason: "Fuel setup or the starting inventory is not done yet." };
    // The day being looked at, or the day before while it is still going on (closing is entered at the end of the day).
    const date = businessDate < data.today ? businessDate : addDays(businessDate, -1);
    const items: FuelCardItem[] = [];
    for (const product of tanks) {
      const start = data.starts.find((item) => item.product === product)?.start_date ?? date;
      if (date < start) continue;
      const month = ledgerMonth(data, product, monthOf(date));
      const row = month.rows.find((item) => item.date === date);
      items.push({ product, label: PRODUCT_LABEL[product], date, closing_entered: row?.e != null, daily: row?.f ?? null, k: month.k, l: month.l,
        check: month.varianceFailed ? "over_limit" : month.shortageRun ? "shortage_run" : "ok" });
    }
    if (items.length === 0) return { state: "missing", date, reason: "The starting inventory begins after this day." };
    const attention = items.some((item) => !item.closing_entered || item.check !== "ok");
    return { state: attention ? "incomplete" : "complete", date, items };
  } catch {
    return { state: "unavailable" };
  }
}

/**
 * The EBT card from the shift entries (owner, 14 Nov 2026): the day looked at, its EBT total (counted in payouts) and how
 * many of its shifts have EBT entered. Null keeps the dashboard's own EBT part (EBT off, or
 * not readable for this person).
 */
export async function ledgerEbtCard(pool: DatabasePool, sessionId: string, locationId: string, businessDate: string, supportGrantId: string | null = null) {
  try {
    const day = await readEbtDay(pool, { sessionId, supportGrantId, locationId, businessDate });
    const state = day.shifts_entered >= day.shifts_count ? "complete" : day.shifts_entered === 0 ? "missing" : "incomplete";
    return { state, date: day.business_date, subtotal: { currency: day.currency, minor_units: String(day.total_cents) },
      reason: `${day.shifts_entered} of ${day.shifts_count} shift${day.shifts_count === 1 ? "" : "s"} entered` } as const;
  } catch {
    return null;
  }
}

/**
 * The PNC card (owner, 14 Nov 2026): the last PNC day that has ended on or before the dashboard's date (a PNC day ends
 * at 10:00 PM). Complete when its receipt matches the drops or the difference has a reason. Null when this person
 * may not read the PNC days (the card keeps what the dashboard already says).
 */
export async function ledgerPncCard(pool: DatabasePool, sessionId: string, locationId: string, businessDate: string, supportGrantId: string | null = null) {
  try {
    const first = await readPncMonth(pool, { sessionId, supportGrantId, locationId, month: businessDate.slice(0, 7) });
    if (!first.manage) return null;
    const day = businessDate < first.today ? businessDate : addDays(first.today, -1);
    const data = day.slice(0, 7) === first.month ? first : await readPncMonth(pool, { sessionId, supportGrantId, locationId, month: day.slice(0, 7) });
    const found = data.days.find((item) => item.date === day);
    if (found === undefined) return null;
    const state = found.receipt === null ? "missing" : found.status === "difference" ? "incomplete" : "complete";
    return { state, date: day, ...(found.difference_cents === null ? {} : { difference: { currency: "USD", minor_units: String(found.difference_cents) } }),
      reason: found.receipt === null ? "No receipt yet" : found.status === "matched" ? "Matched" : found.reason ? `Explained: ${found.reason.text}` : "Needs a reason" } as const;
  } catch {
    return null;
  }
}

/** Replace the Fuel part (gas stations) and the EBT part of a dashboard with the new pages' figures, and decide completeness again. */
export async function withLedgerFuel<T extends object>(pool: DatabasePool, sessionId: string, item: T, supportGrantId: string | null = null): Promise<T> {
  const dashboard = item as Dashboardish;
  if (typeof dashboard.location_id !== "string" || typeof dashboard.business_date !== "string") return item;
  const gas = dashboard.type === "gas_station";
  const fuel = gas ? await ledgerFuelCard(pool, sessionId, dashboard.location_id, dashboard.business_date) : undefined;
  const ownEbt = dashboard.ebt as { state?: unknown } | undefined;
  const ebt = ownEbt?.state === "disabled" ? null : await ledgerEbtCard(pool, sessionId, dashboard.location_id, dashboard.business_date, supportGrantId);
  const pnc = gas ? await ledgerPncCard(pool, sessionId, dashboard.location_id, dashboard.business_date, supportGrantId) : null;
  const next = { ...dashboard, ...(fuel === undefined ? {} : { fuel }), ...(ebt === null ? {} : { ebt }), ...(pnc === null ? {} : { pnc }) } as Dashboardish;
  const keys = ["pos", "pnc", "fuel", "ebt", "lottery"];
  const states = keys.map((key) => String((next[key] as { state?: unknown } | undefined)?.state ?? (gas ? "unavailable" : "not_applicable")));
  const completeness = states.includes("unavailable") ? "unavailable"
    : states.some((state) => !["complete", "disabled", "not_applicable"].includes(state)) ? "incomplete" : "complete";
  if (!gas && ebt === null) return item;
  return { ...next, completeness } as T;
}
