import { withApplicationTransaction, withWorkerTransaction, type DatabasePool, type TenantClient } from "./pool.js";

/**
 * Virtual employees and automatic clock in and out (owner, 31 Dec 2026, migration 291). A virtual employee works at a store but
 * does not use the app: a name, stores and a rate, no sign-in. Hours of someone on automatic come from the published schedule.
 */
export type VirtualRight = "add" | "edit" | "hours" | "shifts";
export const virtualRights: readonly VirtualRight[] = ["add", "edit", "hours", "shifts"];
export interface VirtualStoreInput { readonly location_id: string; readonly hourly_rate: number }
export interface VirtualStore {
  readonly location_id: string; readonly name: string; readonly employee_location_id: string; readonly starts_on: string;
  /** Null when this person may not see it. */ readonly hourly_rate: string | null;
}
export interface VirtualEmployee {
  readonly id: string; readonly version: number; readonly first_name: string; readonly last_name: string; readonly name: string;
  readonly stores: readonly VirtualStore[]; readonly can_edit: boolean; readonly can_delete: boolean;
}
export interface VirtualList {
  /** The stores this person runs, and what they may do with virtual employees there. */
  readonly stores: readonly { readonly id: string; readonly name: string; readonly timezone: string; readonly today: string; readonly owner_side: boolean; readonly can: readonly VirtualRight[] }[];
  readonly people: readonly VirtualEmployee[];
}
export interface VirtualSummary {
  readonly stores: readonly { readonly location_id: string; readonly name: string; readonly timezone: string; readonly week: string; readonly counted_seconds: string; readonly planned_seconds: string;
    readonly earned_minor: string | null; readonly next_shift: { readonly starts_at: string; readonly ends_at: string } | null }[];
  readonly worked: boolean; readonly shifts_ahead: number; readonly due_minor: string;
}
export interface AutoClockPerson {
  readonly employee_location_id: string; readonly membership_id: string; readonly name: string; readonly role: "employee" | "manager"; readonly virtual: boolean; readonly on: boolean;
  /** The next published shift: the first one a change decides. */ readonly next_shift_at: string | null;
}
export interface AutoClockSettings { readonly location_id: string; readonly store: boolean; readonly people: readonly AutoClockPerson[] }
export interface AutoClockMine {
  /** `since`: shifts that start from then on are counted. */
  readonly stores: readonly { readonly location_id: string; readonly name: string; readonly employee_location_id: string; readonly since: string }[];
  readonly asks: readonly { readonly id: string; readonly source_id: string; readonly state: "waiting" | "approved" | "declined" }[];
}
export type AutoDayChange = "scheduled" | "times" | "absent";
export interface AutoClockAsk {
  readonly id: string; readonly location_id: string; readonly location_name: string; readonly timezone: string; readonly name: string; readonly what: "times" | "absent"; readonly reason: string;
  readonly starts_at: string | null; readonly ends_at: string | null; readonly planned_start: string; readonly planned_end: string; readonly mine: boolean;
}
export interface AutoClockWeek {
  /** The Monday of last week; null when this person is not asked to check it. */ readonly week: string | null;
  readonly items: readonly { readonly employee_location_id: string; readonly name: string; readonly counted_seconds: string; readonly planned_seconds: string }[];
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const row = (await client.query<{ result: T | null }>(sql, [...values])).rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Virtual employees unavailable.");
    return row;
  });
}
type Session = { readonly sessionId: string };
type Place = Session & { readonly locationId: string };

export const listVirtualEmployees = (pool: DatabasePool, input: Session) => call<VirtualList>(pool, "SELECT bm.virtual_list($1) AS result", [input.sessionId]);
export const readVirtualSummary = (pool: DatabasePool, input: Session & { readonly id: string }) => call<VirtualSummary>(pool, "SELECT bm.virtual_summary($1,$2) AS result", [input.sessionId, input.id]);
export const createVirtualEmployee = (pool: DatabasePool, input: Session & { readonly firstName: string; readonly lastName: string; readonly startsOn: string; readonly stores: readonly VirtualStoreInput[] }) =>
  call<{ id: string; version: number }>(pool, "SELECT bm.virtual_create($1,$2,$3,$4::date,$5::jsonb) AS result", [input.sessionId, input.firstName, input.lastName, input.startsOn, JSON.stringify(input.stores)]);
export const saveVirtualEmployee = (pool: DatabasePool, input: Session & { readonly id: string; readonly expectedVersion: number; readonly firstName: string; readonly lastName: string; readonly stores: readonly VirtualStoreInput[] }) =>
  call<{ id: string; version: number }>(pool, "SELECT bm.virtual_save($1,$2,$3,$4,$5,$6::jsonb) AS result", [input.sessionId, input.id, input.expectedVersion, input.firstName, input.lastName, JSON.stringify(input.stores)]);
export const deleteVirtualEmployee = (pool: DatabasePool, input: Session & { readonly id: string; readonly expectedVersion: number }) =>
  call<{ status: "deleted" }>(pool, "SELECT bm.virtual_delete($1,$2,$3) AS result", [input.sessionId, input.id, input.expectedVersion]);
export const readVirtualRights = (pool: DatabasePool, input: Place & { readonly membershipId: string }) =>
  call<{ can_edit: boolean; rights: VirtualRight[] }>(pool, "SELECT bm.virtual_rights_read($1,$2,$3) AS result", [input.sessionId, input.locationId, input.membershipId]);
export const setVirtualRights = (pool: DatabasePool, input: Place & { readonly membershipId: string; readonly rights: readonly VirtualRight[] }) =>
  call<{ can_edit: boolean; rights: VirtualRight[] }>(pool, "SELECT bm.virtual_rights_set($1,$2,$3,$4::text[]) AS result", [input.sessionId, input.locationId, input.membershipId, [...input.rights]]);

export const readAutoClock = (pool: DatabasePool, input: Place) => call<AutoClockSettings>(pool, "SELECT bm.auto_clock_read($1,$2) AS result", [input.sessionId, input.locationId]);
/** `employeeLocationId` null: everyone at the store. */
export const setAutoClock = (pool: DatabasePool, input: Place & { readonly employeeLocationId: string | null; readonly on: boolean }) =>
  call<AutoClockSettings>(pool, "SELECT bm.auto_clock_set($1,$2,$3,$4) AS result", [input.sessionId, input.locationId, input.employeeLocationId, input.on]);
export const readMyAutoClock = (pool: DatabasePool, input: Session) => call<AutoClockMine>(pool, "SELECT bm.auto_clock_mine($1) AS result", [input.sessionId]);
export const setAutoClockDay = (pool: DatabasePool, input: Place & { readonly shiftId: string; readonly what: AutoDayChange; readonly startsAt: string | null; readonly endsAt: string | null; readonly reason: string | null; readonly key: string }) =>
  call<{ status: AutoDayChange }>(pool, "SELECT bm.auto_clock_day_set($1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7,$8) AS result",
    [input.sessionId, input.locationId, input.shiftId, input.what, input.startsAt, input.endsAt, input.reason, input.key]);
export const askAutoClockDay = (pool: DatabasePool, input: Session & { readonly shiftId: string; readonly what: "times" | "absent"; readonly startsAt: string | null; readonly endsAt: string | null; readonly reason: string }) =>
  call<{ id: string; state: "waiting" }>(pool, "SELECT bm.auto_clock_ask($1,$2,$3,$4::timestamptz,$5::timestamptz,$6) AS result", [input.sessionId, input.shiftId, input.what, input.startsAt, input.endsAt, input.reason]);
export const listAutoClockAsks = (pool: DatabasePool, input: Session & { readonly locationId: string | null }) => call<{ items: AutoClockAsk[] }>(pool, "SELECT bm.auto_clock_asks_read($1,$2) AS result", [input.sessionId, input.locationId]);
export const decideAutoClockAsk = (pool: DatabasePool, input: Session & { readonly askId: string; readonly approve: boolean }) =>
  call<{ state: "approved" | "declined" }>(pool, "SELECT bm.auto_clock_ask_decide($1,$2,$3) AS result", [input.sessionId, input.askId, input.approve]);
export const readAutoClockWeek = (pool: DatabasePool, input: Place) => call<AutoClockWeek>(pool, "SELECT bm.auto_clock_week($1,$2) AS result", [input.sessionId, input.locationId]);
export const checkAutoClockWeek = (pool: DatabasePool, input: Place & { readonly week: string }) =>
  call<{ status: "checked" }>(pool, "SELECT bm.auto_clock_week_checked($1,$2,$3::date) AS result", [input.sessionId, input.locationId, input.week]);

/** In the entry's own transaction, before it is saved: this entry is for a virtual employee. Both names are kept with it. */
export async function entryForPerson(client: TenantClient, input: Place & { readonly forEmployee?: string | undefined }): Promise<void> {
  if (input.forEmployee !== undefined) await client.query("SELECT bm.entry_for_person($1,$2,$3)", [input.sessionId, input.locationId, input.forEmployee]);
}
/** Worker: the ended shifts of everyone on automatic become time records. Returns how many. */
export async function countAutomaticShifts(pool: DatabasePool, asOf?: string): Promise<number> {
  return withWorkerTransaction(pool, async (client) => (await client.query<{ result: number }>("SELECT bm.auto_clock_run($1::timestamptz) AS result", [asOf ?? null])).rows[0]?.result ?? 0);
}
