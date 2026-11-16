import { withApplicationTransaction, withWorkerTransaction, type DatabasePool } from "./pool.js";

/**
 * Cash reconciliation and Money transfers (owner, 16 Nov 2026, migration 149). Amounts are cents.
 * 'ones' = 1's and 5's (Liquid Cash drops), 'weekend' = Weekend Safe Drop (Reg Safe drops), 'pnc' = PNC.
 */
export type CashKind = "ones" | "weekend";
export type CashTarget = CashKind | "pnc";
export interface CashSide { readonly location_id: string; readonly location: string; readonly type: CashTarget; readonly type_name: string }
export interface CashMovement {
  readonly id: string; readonly kind: "pickup" | "convert" | "transfer"; readonly side: "out" | "in"; readonly cents: number;
  readonly at: string; readonly on: string; readonly saved_at: string; readonly by: string; readonly auto: boolean; readonly full: boolean;
  readonly note: string | null; readonly photo: string | null; readonly pnc_date: string | null; readonly before: number | null; readonly after: number | null;
  readonly from: CashSide; readonly to: CashSide | null; readonly state: "active" | "undone";
  readonly undone_by: string | null; readonly undone_at: string | null; readonly undo_reason: string | null;
}
export interface CashBook {
  readonly balance: number; readonly last_pickup: CashMovement | null; readonly drop_count: number;
  readonly drops: readonly { readonly at: string; readonly cents: number; readonly person: string; readonly changed: boolean }[];
  readonly history: readonly CashMovement[];
}
export interface CashPage {
  readonly location_id: string; readonly location: string; readonly timezone: string; readonly owner: boolean; readonly today: string;
  readonly setup: { readonly start_date: string; readonly ones_opening: number; readonly weekend_opening: number; readonly weekend_mode: "all" | "sat_sun";
    readonly auto_convert: boolean; readonly version: number; readonly set_by: string; readonly set_at: string } | null;
  readonly next_convert: string; readonly ones: CashBook | null; readonly weekend: CashBook | null;
  readonly managers: readonly { readonly membership_id: string; readonly name: string; readonly on: boolean }[];
}
export interface CashPlace {
  readonly id: string; readonly name: string; readonly timezone: string; readonly today: string; readonly setup: boolean;
  readonly start_date: string | null; readonly ones: number | null; readonly weekend: number | null;
}
export interface CashTransfers { readonly owner: boolean; readonly places: readonly CashPlace[]; readonly transfers: readonly CashMovement[] }

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Cash unavailable.");
    return row;
  });
}
type Session = { readonly sessionId: string };
type Place = Session & { readonly locationId: string };

export const readCash = (pool: DatabasePool, input: Place) =>
  call<CashPage>(pool, "SELECT bm.cash_read($1,$2) AS result", [input.sessionId, input.locationId]);
export const saveCashStart = (pool: DatabasePool, input: Place & { readonly startDate: string; readonly ones: number; readonly weekend: number;
  readonly expectedVersion: number; readonly reason: string | null }) =>
  call<CashPage>(pool, "SELECT bm.cash_setup($1,$2,$3::date,$4,$5,$6,$7) AS result",
    [input.sessionId, input.locationId, input.startDate, input.ones, input.weekend, input.expectedVersion, input.reason]);
export const saveCashWeekendSettings = (pool: DatabasePool, input: Place & { readonly mode: "all" | "sat_sun"; readonly auto: boolean; readonly expectedVersion: number }) =>
  call<CashPage>(pool, "SELECT bm.cash_weekend_settings($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.locationId, input.mode, input.auto, input.expectedVersion]);
export const saveCashManagerAccess = (pool: DatabasePool, input: Place & { readonly membershipId: string; readonly allowed: boolean }) =>
  call<CashPage>(pool, "SELECT bm.cash_manager_access($1,$2,$3,$4) AS result", [input.sessionId, input.locationId, input.membershipId, input.allowed]);
export const recordCashPickup = (pool: DatabasePool, input: Place & { readonly requestId: string; readonly kind: CashKind; readonly cents: number;
  readonly full: boolean; readonly at: string | null; readonly note: string | null; readonly photo: string | null }) =>
  call<CashPage>(pool, "SELECT bm.cash_pickup($1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$9) AS result",
    [input.sessionId, input.requestId, input.locationId, input.kind, input.cents, input.full, input.at, input.note, input.photo]);
export const convertCashWeekend = (pool: DatabasePool, input: Place & { readonly requestId: string; readonly note: string | null }) =>
  call<CashPage>(pool, "SELECT bm.cash_convert($1,$2,$3,$4) AS result", [input.sessionId, input.requestId, input.locationId, input.note]);
export const undoCashMovement = (pool: DatabasePool, input: Session & { readonly movementId: string; readonly reason: string }) =>
  call<{ status: "undone"; id: string }>(pool, "SELECT bm.cash_undo($1,$2,$3) AS result", [input.sessionId, input.movementId, input.reason]);
export const readCashTransfers = (pool: DatabasePool, input: Session & { readonly from: string; readonly to: string; readonly cancelled: boolean }) =>
  call<CashTransfers>(pool, "SELECT bm.cash_transfers_read($1,$2::date,$3::date,$4) AS result", [input.sessionId, input.from, input.to, input.cancelled]);
export const recordCashTransfer = (pool: DatabasePool, input: Session & { readonly requestId: string; readonly fromLocationId: string; readonly fromKind: CashKind;
  readonly toLocationId: string; readonly toKind: CashTarget; readonly cents: number; readonly date: string; readonly note: string | null; readonly photo: string | null }) =>
  call<{ status: "saved"; id: string }>(pool, "SELECT bm.cash_transfer($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10) AS result",
    [input.sessionId, input.requestId, input.fromLocationId, input.fromKind, input.toLocationId, input.toKind, input.cents, input.date, input.note, input.photo]);

/** Worker: weekend money still on hand at Monday 9 PM (location time) joins Monday's PNC. Returns how many locations converted. */
export async function convertDueWeekendCash(pool: DatabasePool, asOf?: string): Promise<number> {
  return withWorkerTransaction(pool, async (client) => {
    const row = (await client.query<{ result: number }>("SELECT bm.cash_weekend_autoconvert($1::timestamptz) AS result", [asOf ?? null])).rows[0];
    return row?.result ?? 0;
  });
}
