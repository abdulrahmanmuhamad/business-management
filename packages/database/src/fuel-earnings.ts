import type { DatabasePool } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";
import type { FuelProduct } from "./fuel-ledger.js";

/**
 * How a station earns from gas (owner, 19 Nov 2026; migration 168): buy and sell, or a commission per gallon per grade.
 * A model change starts on the 1st of a month; each commission rate has its own start date and history.
 */
export type FuelEarningModel = "buy_sell" | "commission";
export interface FuelEarnings {
  readonly location_name: string;
  readonly today: string;
  readonly can_manage: boolean;
  readonly model: FuelEarningModel;
  readonly model_since: string | null;
  readonly scheduled: readonly { readonly model: FuelEarningModel; readonly starts_on: string }[];
  readonly month_options: readonly string[];
  readonly products: readonly FuelProduct[];
  readonly rates: readonly { readonly product: FuelProduct; readonly starts_on: string; readonly rate_e4: number }[];
}
export interface FuelEarningsChange {
  readonly model: FuelEarningModel;
  readonly model_starts_on: string | null;
  readonly rates: readonly { readonly product: FuelProduct; readonly rate_e4: number }[];
  readonly rates_start_on: string | null;
}

async function call(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<FuelEarnings> {
  return withApplicationTransaction(pool, async (client) => {
    const row = (await client.query<{ result: FuelEarnings | null }>(sql, [...values])).rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Fuel setup unavailable.");
    return row;
  });
}
export const readFuelEarnings = (pool: DatabasePool, sessionId: string, locationId: string) =>
  call(pool, "SELECT bm.fuel_earnings_read($1::uuid,$2::uuid) AS result", [sessionId, locationId]);
export const saveFuelEarnings = (pool: DatabasePool, sessionId: string, locationId: string, change: FuelEarningsChange) =>
  call(pool, "SELECT bm.fuel_earnings_save($1::uuid,$2::uuid,$3::jsonb) AS result", [sessionId, locationId, JSON.stringify(change)]);
