import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/**
 * Past sales for the landing page's sales chart (owner, 15 Nov 2026, migration 145). Uploaded rows only feed the chart;
 * the system's own numbers win for the same day.
 */
export interface SalesHistoryRowInput {
  readonly location_id: string;
  readonly period: "day" | "month";
  readonly date: string;
  readonly inside_cents: number | null;
  readonly gas_cents: number | null;
  readonly gal_regular: number | null;
  readonly gal_mid: number | null;
  readonly gal_premium: number | null;
  readonly gal_diesel: number | null;
}
export type SalesHistoryRow = Omit<SalesHistoryRowInput, "location_id">;
export interface SalesHistoryUpload {
  readonly id: string; readonly filename: string; readonly rows: number; readonly by: string; readonly at: string;
  readonly from: string | null; readonly through: string | null;
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Sales history unavailable.");
    return row;
  });
}

export const uploadSalesHistory = (pool: DatabasePool, input: { readonly sessionId: string; readonly filename: string; readonly rows: readonly SalesHistoryRowInput[] }) =>
  call<{ id: string; rows: number }>(pool, "SELECT bm.sales_history_upload($1,$2,$3::jsonb) AS result", [input.sessionId, input.filename, JSON.stringify(input.rows)]);
export const listSalesHistoryUploads = (pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string }) =>
  call<{ uploads: SalesHistoryUpload[] }>(pool, "SELECT bm.sales_history_uploads_list($1,$2) AS result", [input.sessionId, input.locationId]);
export const undoSalesHistoryUpload = (pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string; readonly uploadId: string }) =>
  call<{ status: "undone" }>(pool, "SELECT bm.sales_history_undo($1,$2,$3) AS result", [input.sessionId, input.locationId, input.uploadId]);
export const readLandingLocationInfo = (pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string }) =>
  call<{ location_id: string; name: string; type: "gas_station" | "restaurant"; timezone: string; today: string; owner: boolean }>(pool, "SELECT bm.landing_location_info($1,$2) AS result", [input.sessionId, input.locationId]);
export const readSalesHistory = (pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string; readonly from: string; readonly through: string }) =>
  call<{ rows: SalesHistoryRow[] }>(pool, "SELECT bm.sales_history_read($1,$2,$3::date,$4::date) AS result", [input.sessionId, input.locationId, input.from, input.through]);

/** Post-#252 audit CP12 (migration 233): the first day of uploaded history this person may read at a station, or null. */
export const readSalesHistoryFirst = async (pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string }): Promise<string | null> =>
  withApplicationTransaction(pool, async (client) =>
    (await client.query<{ first: string | null }>("SELECT to_char(bm.sales_history_first($1,$2), 'YYYY-MM-DD') AS first", [input.sessionId, input.locationId])).rows[0]?.first ?? null);
