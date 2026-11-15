import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/**
 * Lottery redesign (owner, 15 Nov 2026): one lottery day per business day (Register and Actual for Lotto sales,
 * Scratch-off and Lotto paid out), report photos, and the scratch-off table of cells and packs. Migration 144.
 * Amounts are whole cents; numbers are ticket numbers.
 */
export interface LotteryLine { readonly register: number | null; readonly actual: number | null }
export interface LotteryLines {
  readonly lotto: LotteryLine;
  readonly scratch: LotteryLine & { readonly missing: number };
  readonly payout: LotteryLine;
}
export interface LotteryRow {
  readonly pack_id: string;
  readonly pack_version: number;
  readonly cell_id: string;
  readonly cell_number: number;
  readonly game_name: string;
  readonly book_number: string;
  readonly ticket_cents: number;
  readonly direction: "down" | "up";
  readonly opening: number;
  readonly closing: number | null;
  readonly sold: number | null;
  readonly total_cents: number | null;
  /** The pack went in this day (after a sold-out or replaced pack, or a new cell). */
  readonly started_today: boolean;
  /** The pack ended this day: sold_out, replaced or removed (cell taken out). */
  readonly end_reason: "sold_out" | "replaced" | "removed" | null;
  readonly closing_by: string | null;
  readonly closing_at: string | null;
  readonly can_close: boolean;
}
export interface LotteryPhoto { readonly evidence_id: string; readonly kind: "machine" | "register"; readonly added_by: string; readonly can_remove: boolean }
export interface LotteryDayView {
  readonly business_date: string;
  readonly today: string;
  readonly manage: boolean;
  readonly owner: boolean;
  readonly can_write: boolean;
  readonly carry_over: boolean;
  readonly currency: string;
  /** With "Carry over a missed day" off: the day to enter first. */
  readonly enter_first: string | null;
  readonly cells: number;
  readonly day: {
    readonly version: number; readonly created_by: string; readonly created_at: string;
    readonly updated_by: string; readonly updated_at: string; readonly can_change: boolean;
  } | null;
  readonly lines: LotteryLines;
  readonly photos: readonly LotteryPhoto[];
  readonly table: readonly LotteryRow[];
}
export interface LotteryPeriodDay {
  readonly date: string; readonly entered: boolean; readonly lines: LotteryLines;
  readonly machine_photos: number; readonly register_photos: number; readonly saved_by: string | null;
}
export interface LotteryPeriod { readonly today: string; readonly first_date: string | null; readonly days: readonly LotteryPeriodDay[] }
export interface LotteryPackInput {
  readonly gameName: string; readonly bookNumber: string; readonly ticketCents: number; readonly opening: number;
  readonly direction: "down" | "up"; readonly closing: number | null;
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Lottery unavailable.");
    return row as T;
  });
}
type Base = { readonly sessionId: string; readonly locationId: string };

export const readLotteryDay = (pool: DatabasePool, input: Base & { readonly supportGrantId?: string | null; readonly businessDate: string }) =>
  call<LotteryDayView>(pool, "SELECT bm.lottery_day_view($1,$2,$3,$4::date) AS result", [input.sessionId, input.supportGrantId ?? null, input.locationId, input.businessDate]);

export const saveLotteryDay = (pool: DatabasePool, input: Base & {
  readonly businessDate: string; readonly expectedVersion: number;
  readonly lottoRegister: number | null; readonly lottoActual: number | null; readonly scratchRegister: number | null;
  readonly payoutRegister: number | null; readonly payoutActual: number | null;
  /** New report photos saved with the numbers (a day with numbers needs a photo of each report it uses). */
  readonly machinePhotos?: readonly string[]; readonly registerPhotos?: readonly string[];
}) => call<{ status: string; version: number }>(pool, "SELECT bm.lottery_day_save($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10::uuid[],$11::uuid[]) AS result",
  [input.sessionId, input.locationId, input.businessDate, input.expectedVersion, input.lottoRegister, input.lottoActual,
    input.scratchRegister, input.payoutRegister, input.payoutActual, [...(input.machinePhotos ?? [])], [...(input.registerPhotos ?? [])]]);

export const addLotteryPhotos = (pool: DatabasePool, input: Base & { readonly businessDate: string; readonly kind: "machine" | "register"; readonly photos: readonly string[] }) =>
  call<{ status: string }>(pool, "SELECT bm.lottery_photos_add($1,$2,$3::date,$4,$5::uuid[]) AS result",
    [input.sessionId, input.locationId, input.businessDate, input.kind, [...input.photos]]);

export const removeLotteryPhoto = (pool: DatabasePool, input: Base & { readonly evidenceId: string }) =>
  call<{ status: string }>(pool, "SELECT bm.lottery_photo_remove($1,$2,$3) AS result", [input.sessionId, input.locationId, input.evidenceId]);

export const saveLotteryClosings = (pool: DatabasePool, input: Base & { readonly businessDate: string; readonly items: readonly { readonly packId: string; readonly closing: number }[] }) =>
  call<{ status: string; saved: number }>(pool, "SELECT bm.lottery_closings_save($1,$2,$3::date,$4::jsonb) AS result",
    [input.sessionId, input.locationId, input.businessDate, JSON.stringify(input.items.map((item) => ({ pack_id: item.packId, closing: item.closing })))]);

export const changeLotteryPack = (pool: DatabasePool, input: Base & LotteryPackInput & {
  readonly businessDate: string; readonly cellId: string; readonly expectedPackId: string; readonly lastNumber: number; readonly reason: "sold_out" | "replaced";
}) => call<{ status: string; pack_id: string }>(pool, "SELECT bm.lottery_pack_change($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) AS result",
  [input.sessionId, input.locationId, input.businessDate, input.cellId, input.expectedPackId, input.lastNumber, input.reason,
    input.gameName, input.bookNumber, input.ticketCents, input.opening, input.direction, input.closing]);

export const addLotteryCell = (pool: DatabasePool, input: Base & LotteryPackInput & { readonly businessDate: string; readonly cellNumber: number }) =>
  call<{ status: string; cell_id: string; pack_id: string }>(pool, "SELECT bm.lottery_cell_add($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10) AS result",
    [input.sessionId, input.locationId, input.businessDate, input.cellNumber, input.gameName, input.bookNumber, input.ticketCents,
      input.opening, input.direction, input.closing]);

export const removeLotteryCell = (pool: DatabasePool, input: Base & { readonly businessDate: string; readonly cellId: string; readonly expectedPackId: string; readonly lastNumber: number }) =>
  call<{ status: string }>(pool, "SELECT bm.lottery_cell_remove($1,$2,$3::date,$4,$5,$6) AS result",
    [input.sessionId, input.locationId, input.businessDate, input.cellId, input.expectedPackId, input.lastNumber]);

export const fixLotteryPack = (pool: DatabasePool, input: Base & {
  readonly packId: string; readonly expectedVersion: number; readonly gameName: string; readonly bookNumber: string;
  readonly ticketCents: number; readonly opening: number; readonly direction: "down" | "up"; readonly reason: string;
}) => call<{ status: string; version: number }>(pool, "SELECT bm.lottery_pack_fix($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result",
  [input.sessionId, input.locationId, input.packId, input.expectedVersion, input.gameName, input.bookNumber, input.ticketCents,
    input.opening, input.direction, input.reason]);

export const readLotteryPeriod = (pool: DatabasePool, input: Base & { readonly fromDate: string; readonly throughDate: string }) =>
  call<LotteryPeriod>(pool, "SELECT bm.lottery_period($1,$2,$3::date,$4::date) AS result", [input.sessionId, input.locationId, input.fromDate, input.throughDate]);

export const saveLotteryCarryOver = (pool: DatabasePool, input: Base & { readonly carryOver: boolean }) =>
  call<{ carry_over: boolean }>(pool, "SELECT bm.lottery_carry_over_save($1,$2,$3) AS result", [input.sessionId, input.locationId, input.carryOver]);
