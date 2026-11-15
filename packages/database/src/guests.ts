import { hashEnrollmentSecret, newEnrollmentSecret } from "./enrollment.js";
import { withApplicationTransaction, withWorkerTransaction, type DatabasePool } from "./pool.js";

/**
 * Guest employees (owner, 15 Nov 2026, migration 146): someone who works at one location for a set period, on picked
 * days inside it. Their access closes by itself at the end of the last work day.
 */
export interface GuestDayInput { readonly date: string; readonly start: string | null; readonly end: string | null }
export interface GuestDay extends GuestDayInput { readonly starts_at: string; readonly ends_at: string; readonly started: boolean }
export interface Guest {
  readonly id: string; readonly location_id: string; readonly name: string; readonly first_name: string; readonly last_name: string;
  readonly email: string; readonly status: "invited" | "active" | "ended"; readonly period_from: string; readonly period_to: string;
  readonly days: readonly GuestDay[]; readonly starts_at: string; readonly ends_at: string; readonly hourly_rate: string | null;
  readonly ended_at: string | null; readonly end_reason: "time" | "early" | null; readonly clock_closed: boolean; readonly version: number;
  readonly employee_location_id: string | null; readonly clocked_in: boolean; readonly worked_seconds: number;
}
export interface GuestScheduleDay {
  readonly pass_id: string; readonly name: string; readonly status: Guest["status"]; readonly date: string;
  readonly start: string | null; readonly end: string | null; readonly last_day: boolean; readonly ends_at: string;
}
export interface GuestInviteInfo {
  readonly first_name: string; readonly last_name: string; readonly status: Guest["status"]; readonly ends_at: string;
  readonly location_name: string; readonly timezone: string; readonly days: readonly GuestDayInput[];
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Guests unavailable.");
    return row;
  });
}
type Base = { readonly sessionId: string; readonly locationId: string };

/** Adds a guest. `secret` is the invite link's secret (null when a returning guest starts right away). */
export async function createGuest(pool: DatabasePool, input: Base & {
  readonly firstName: string; readonly lastName: string; readonly email: string; readonly periodFrom: string; readonly periodTo: string;
  readonly days: readonly GuestDayInput[]; readonly hourlyRate: number | null;
}): Promise<{ id: string; status: "invited" | "active"; ends_at: string; secret: string | null }> {
  const secret = newEnrollmentSecret();
  const result = await call<{ id: string; invite: boolean; status: "invited" | "active"; ends_at: string }>(pool,
    "SELECT bm.guest_create($1,$2,$3,$4,$5,$6::date,$7::date,$8::jsonb,$9,$10) AS result",
    [input.sessionId, input.locationId, input.firstName, input.lastName, input.email, input.periodFrom, input.periodTo,
      JSON.stringify(input.days), input.hourlyRate, hashEnrollmentSecret(secret)]);
  return { id: result.id, status: result.status, ends_at: result.ends_at, secret: result.invite ? secret : null };
}
export const listGuests = (pool: DatabasePool, input: Base) =>
  call<{ today: string; timezone: string; items: Guest[] }>(pool, "SELECT bm.guest_list($1,$2) AS result", [input.sessionId, input.locationId]);
export const setGuestDays = (pool: DatabasePool, input: Base & {
  readonly guestId: string; readonly expectedVersion: number; readonly periodFrom: string; readonly periodTo: string; readonly days: readonly GuestDayInput[];
}) => call<{ status: "saved"; ends_at: string }>(pool, "SELECT bm.guest_set_days($1,$2,$3,$4,$5::date,$6::date,$7::jsonb) AS result",
  [input.sessionId, input.locationId, input.guestId, input.expectedVersion, input.periodFrom, input.periodTo, JSON.stringify(input.days)]);
export const endGuest = (pool: DatabasePool, input: Base & { readonly guestId: string }) =>
  call<{ status: "ended" }>(pool, "SELECT bm.guest_end($1,$2,$3) AS result", [input.sessionId, input.locationId, input.guestId]);
export const activateMyGuestAccess = (pool: DatabasePool, sessionId: string) =>
  call<{ guest: boolean }>(pool, "SELECT bm.guest_activate_mine($1) AS result", [sessionId]);
export const readMyGuestAccess = (pool: DatabasePool, sessionId: string) =>
  call<{ guest: (Guest & { location_name: string; timezone: string }) | null }>(pool, "SELECT bm.guest_mine($1) AS result", [sessionId]);
export const readGuestSchedule = (pool: DatabasePool, input: Base & { readonly from: string; readonly through: string }) =>
  call<{ items: GuestScheduleDay[] }>(pool, "SELECT bm.guest_schedule($1,$2,$3::date,$4::date) AS result", [input.sessionId, input.locationId, input.from, input.through]);
export async function readGuestInvite(pool: DatabasePool, secret: string): Promise<GuestInviteInfo | null> {
  return withApplicationTransaction(pool, async (client) => (await client.query<{ result: GuestInviteInfo | null }>(
    "SELECT bm.guest_invite_info($1) AS result", [hashEnrollmentSecret(secret)])).rows[0]?.result ?? null);
}
/** Worker: close guests whose end time has passed. */
export async function endDueGuests(pool: DatabasePool): Promise<{ status: "idle" | "processed"; ended: number }> {
  return withWorkerTransaction(pool, async (client) => {
    const value = (await client.query<{ result: { status: "idle" | "processed"; ended: number } }>("SELECT bm.guest_end_due() AS result")).rows[0]?.result;
    if (value === undefined) throw new Error("Guest sweep unavailable.");
    return value;
  });
}
