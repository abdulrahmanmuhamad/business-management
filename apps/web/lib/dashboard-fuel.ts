import { readFuelLedger, type DatabasePool } from "@bm/database";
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
    const data = await readFuelLedger(pool, { sessionId, locationId, throughDate: businessDate });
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

/** Replace the Fuel part of a gas station's dashboard with the ledger's, and decide completeness again. */
export async function withLedgerFuel<T extends object>(pool: DatabasePool, sessionId: string, item: T): Promise<T> {
  const dashboard = item as Dashboardish;
  if (dashboard.type !== "gas_station" || typeof dashboard.location_id !== "string" || typeof dashboard.business_date !== "string") return item;
  const fuel = await ledgerFuelCard(pool, sessionId, dashboard.location_id, dashboard.business_date);
  const states = ["pos", "pnc", "ebt", "lottery"].map((key) => String((dashboard[key] as { state?: unknown } | undefined)?.state ?? "unavailable")).concat(fuel.state);
  const completeness = states.includes("unavailable") ? "unavailable"
    : states.some((state) => !["complete", "disabled", "not_applicable"].includes(state)) ? "incomplete" : "complete";
  return { ...item, fuel, completeness } as T;
}
