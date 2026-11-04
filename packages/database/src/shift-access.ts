import { withApplicationTransaction, type DatabasePool } from "./pool.js";

export interface LocationShiftAccess {
  readonly location_id: string;
  readonly shift_only: boolean;
  readonly grace_minutes: number;
  readonly version: number;
  readonly can_edit: boolean;
}

async function call(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<LocationShiftAccess> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: LocationShiftAccess | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === null || row === undefined) throw new Error("Shift access setting unavailable.");
    return row;
  });
}

/** Any active member may read the location's shift-only switch and grace; only owners and partners can edit. */
export function getLocationShiftAccess(pool: DatabasePool, input: { sessionId: string; locationId: string }) {
  return call(pool, "SELECT bm.get_location_shift_access($1,$2) AS result", [input.sessionId, input.locationId]);
}

export function setLocationShiftAccess(pool: DatabasePool, input: {
  sessionId: string; locationId: string; shiftOnly: boolean; graceMinutes: number; expectedVersion: number;
}) {
  return call(pool, "SELECT bm.set_location_shift_access($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.locationId, input.shiftOnly, input.graceMinutes, input.expectedVersion]);
}

export interface ShiftWindow {
  readonly id: string; readonly starts_at: string; readonly ends_at: string;
  readonly opens_at: string; readonly closes_at: string;
}
export interface OwnTotals { readonly count: number; readonly total_minor_units: string }
export interface MyShiftStatus {
  readonly location_id: string;
  readonly shift_only: boolean;
  readonly grace_minutes: number;
  /** Only employees (never support) can be locked out by the switch. */
  readonly applies_to_me: boolean;
  readonly live: boolean | null;
  readonly locked: boolean;
  readonly now: string;
  readonly current_shift: ShiftWindow | null;
  readonly next_shift: ShiftWindow | null;
  readonly previous_shift: ShiftWindow | null;
  readonly previous_totals: {
    readonly since: string; readonly currency: string;
    readonly safe_drops: OwnTotals; readonly payouts: OwnTotals;
  } | null;
}

/** The signed-in person's shift status at a location: the lock, the countdown and the previous-shift view. */
export function getMyShiftStatus(pool: DatabasePool, input: { sessionId: string; locationId: string }): Promise<MyShiftStatus> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: MyShiftStatus | null }>(
      "SELECT bm.get_my_shift_status($1,$2) AS result", [input.sessionId, input.locationId]);
    const row = result.rows[0]?.result;
    if (row === null || row === undefined) throw new Error("Shift status unavailable.");
    return row;
  });
}
