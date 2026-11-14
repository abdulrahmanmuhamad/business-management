import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/**
 * EBT by shift (owner, 14 Nov 2026): the shifts are the calendar's shift pattern for the day; each shift holds EBT
 * entries with photos of the EBT slip. EBT counts in the day's payout total. Migration 138.
 */
export interface EbtEntry {
  readonly id: string;
  readonly amount_cents: number;
  readonly note: string;
  readonly version: number;
  readonly created_by: string;
  readonly created_by_me: boolean;
  readonly created_at: string;
  readonly edited: boolean;
  readonly updated_by: string;
  readonly updated_at: string;
  readonly photos: readonly string[];
  /** The person who entered it (within 36 hours) and owners, partners and managers. */
  readonly can_change: boolean;
}

export interface EbtShift {
  readonly position: number;
  readonly label: string;
  readonly start: string | null;
  readonly end: string | null;
  readonly people: readonly string[];
  /** The asking person is scheduled in this shift. */
  readonly mine: boolean;
  readonly total_cents: number;
  readonly entries: readonly EbtEntry[];
  readonly can_add: boolean;
}

export interface EbtShiftDay {
  readonly business_date: string;
  readonly today: string;
  readonly manage: boolean;
  readonly can_write: boolean;
  readonly currency: string;
  readonly total_cents: number;
  readonly shifts_entered: number;
  readonly shifts_count: number;
  readonly shifts: readonly EbtShift[];
}

export interface EbtHistory {
  readonly today: string;
  readonly first_date: string | null;
  readonly days: readonly { readonly date: string; readonly shifts: readonly { readonly position: number; readonly label: string; readonly cents: number | null }[] }[];
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === undefined || row === null) throw new Error("EBT unavailable.");
    return row as T;
  });
}

/** A support session (supportGrantId) may read, for the dashboard; it never writes. */
export const readEbtDay = (pool: DatabasePool, input: { sessionId: string; supportGrantId?: string | null; locationId: string; businessDate: string }) =>
  call<EbtShiftDay>(pool, "SELECT bm.ebt_day_read($1,$2,$3,$4::date) AS result", [input.sessionId, input.supportGrantId ?? null, input.locationId, input.businessDate]);

export const createEbtEntry = (pool: DatabasePool, input: {
  sessionId: string; locationId: string; businessDate: string; position: number; amountCents: number; note: string; photos: readonly string[];
}) => call<{ status: string; id: string }>(pool, "SELECT bm.ebt_entry_create($1,$2,$3::date,$4::smallint,$5::bigint,$6,$7::uuid[]) AS result",
  [input.sessionId, input.locationId, input.businessDate, input.position, input.amountCents, input.note, [...input.photos]]);

export const updateEbtEntry = (pool: DatabasePool, input: {
  sessionId: string; locationId: string; entryId: string; expectedVersion: number; amountCents: number; note: string;
  /** New photos replace the old ones; null keeps them. */
  photos: readonly string[] | null;
}) => call<{ status: string; id: string; version: number }>(pool, "SELECT bm.ebt_entry_update($1,$2,$3,$4,$5::bigint,$6,$7::uuid[]) AS result",
  [input.sessionId, input.locationId, input.entryId, input.expectedVersion, input.amountCents, input.note, input.photos === null ? null : [...input.photos]]);

export const deleteEbtEntry = (pool: DatabasePool, input: { sessionId: string; locationId: string; entryId: string; expectedVersion: number }) =>
  call<{ status: string }>(pool, "SELECT bm.ebt_entry_delete($1,$2,$3,$4) AS result",
    [input.sessionId, input.locationId, input.entryId, input.expectedVersion]);

export const readEbtHistory = (pool: DatabasePool, input: { sessionId: string; locationId: string; fromDate: string; throughDate: string }) =>
  call<EbtHistory>(pool, "SELECT bm.ebt_history($1,$2,$3::date,$4::date) AS result", [input.sessionId, input.locationId, input.fromDate, input.throughDate]);
