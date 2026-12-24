import type { DatabasePool } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";

/** A running Clock in / Clock out, kept on the server (migration 130). Work records, not proof of attendance. */
export interface WorkClock {
  readonly id: string;
  readonly version: number;
  readonly location_id: string;
  readonly location_name: string | null;
  readonly employee_location_id: string;
  readonly kind: "shift" | "coverage";
  readonly source_id: string;
  readonly source_starts_at: string;
  readonly source_ends_at: string;
  /** The moment Clock in was pressed (migration 282). The clock never starts before it. */
  readonly pressed_at: string;
  readonly started_at: string;
  readonly break_started_at: string | null;
  readonly breaks: readonly { readonly starts_at: string; readonly ends_at: string }[];
  readonly stopped_at: string | null;
  /** When the person clocked out (migration 221); extra time after the shift ends here. */
  readonly clocked_out_at?: string | null;
  readonly status: "open";
}
export type WorkClockAction = "adjust_start" | "break_start" | "break_end" | "stop" | "finish";
export interface ClockedInPerson {
  readonly id: string;
  readonly person: string;
  readonly started_at: string;
  readonly on_break: boolean;
  readonly stopped: boolean;
  readonly shift_ends_at: string;
  readonly kind: "shift" | "coverage";
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === null || row === undefined) throw new Error("Clock unavailable.");
    return row;
  });
}

export function getMyWorkClock(pool: DatabasePool, input: { sessionId: string }) {
  return call<{ clock: WorkClock | null }>(pool, "SELECT bm.work_clock_mine($1) AS result", [input.sessionId]);
}

export function startWorkClock(pool: DatabasePool, input: {
  sessionId: string; locationId: string; kind: "shift" | "coverage"; sourceId: string; startedAt: string | null;
}) {
  return call<{ clock: WorkClock }>(pool, "SELECT bm.work_clock_start($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.locationId, input.kind, input.sourceId, input.startedAt]);
}

export function updateWorkClock(pool: DatabasePool, input: {
  sessionId: string; clockId: string; expectedVersion: number; action: WorkClockAction; startedAt: string | null;
}) {
  return call<{ clock: WorkClock | null; status: string }>(pool, "SELECT bm.work_clock_update($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.clockId, input.expectedVersion, input.action, input.startedAt]);
}

/** Discards my own clock. The clock and the reason stay in its history (migration 282). */
export function discardWorkClock(pool: DatabasePool, input: { sessionId: string; clockId: string; expectedVersion: number; reason: string }) {
  return call<{ clock: null; status: string }>(pool, "SELECT bm.work_clock_discard($1,$2,$3,$4) AS result",
    [input.sessionId, input.clockId, input.expectedVersion, input.reason]);
}

export function listClockedIn(pool: DatabasePool, input: { sessionId: string; locationId: string }) {
  return call<{ items: readonly ClockedInPerson[] }>(pool, "SELECT bm.work_clock_location($1,$2) AS result", [input.sessionId, input.locationId]);
}

/** Managers and owners: close someone's open clock with an end time between the clock-in and the shift end (migration 151). */
export function forceWorkClock(pool: DatabasePool, input: { sessionId: string; locationId: string; clockId: string; endAt: string; reason: string | null }) {
  return call<{ status: "stopped" }>(pool, "SELECT bm.work_clock_force($1,$2,$3,$4::timestamptz,$5) AS result",
    [input.sessionId, input.locationId, input.clockId, input.endAt, input.reason]);
}
