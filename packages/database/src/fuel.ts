import { withApplicationTransaction, type DatabasePool } from "./pool.js";
import { applyLargeAmountConfirmation } from "./operations.js";

export interface FuelSession { readonly sessionId: string; readonly supportGrantId?: string; readonly locationId: string }
export type FuelAction = "create" | "correct" | "cancel" | "confirm";
export type FuelCollection = "configuration" | "worksheets" | "contributions" | "revisions" | "detail";
export interface FuelPage {
  readonly items: readonly Record<string, unknown>[];
  readonly next: string | null;
  readonly last_version: number | null;
  readonly as_of: string;
  readonly authority: string;
}
export function discoverOwnFuel(pool: DatabasePool, input: {
  readonly sessionId: string; readonly collection: "contributions" | "detail" | "revisions";
  readonly contributionId?: string; readonly limit?: number; readonly afterId?: string;
  readonly afterVersion?: number; readonly asOf?: string; readonly authority?: string; readonly headVersion?: number;
}): Promise<FuelPage & { readonly head_version: number | null }> {
  return capability(pool,"SELECT bm.fuel_personal_discover($1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$9) AS result",
    [input.sessionId,input.collection,input.contributionId??null,input.limit??25,input.afterId??null,
      input.afterVersion??null,input.asOf??null,input.authority??null,input.headVersion??null]);
}
async function capability<T>(pool: DatabasePool, statement: string, values: readonly unknown[], flags: { readonly largeAmountConfirmed?: boolean; readonly enforceLargeAmountCap?: boolean } = {}): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    await applyLargeAmountConfirmation(client, flags);
    const result = await client.query<{ result: T }>(statement, [...values]);
    if (result.rows[0] === undefined) throw new Error("Fuel capability returned no result.");
    return result.rows[0].result;
  });
}
export function mutateFuel(pool: DatabasePool, input: FuelSession & {
  readonly action: FuelAction; readonly recordId?: string; readonly payload: Readonly<Record<string, unknown>>; readonly idempotencyKey: string;
  readonly largeAmountConfirmed?: boolean; readonly enforceLargeAmountCap?: boolean;
}): Promise<Record<string, unknown>> {
  return capability(pool, "SELECT bm.fuel_mutate($1,$2,$3,$4,$5,$6::jsonb,$7) AS result",
    [input.sessionId,input.supportGrantId??null,input.locationId,input.action,input.recordId??null,JSON.stringify(input.payload),input.idempotencyKey],{...(input.largeAmountConfirmed===undefined?{}:{largeAmountConfirmed:input.largeAmountConfirmed}),...(input.enforceLargeAmountCap===undefined?{}:{enforceLargeAmountCap:input.enforceLargeAmountCap})});
}
export function configureFuel(pool: DatabasePool, input: FuelSession & {
  readonly kind: "grade" | "tank"; readonly recordId?: string; readonly gradeId?: string;
  readonly label: string; readonly active: boolean; readonly expectedVersion: number; readonly idempotencyKey: string;
}): Promise<Record<string, unknown>> {
  return capability(pool, "SELECT bm.fuel_configuration($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result",
    [input.sessionId,input.supportGrantId??null,input.locationId,input.kind,input.recordId??null,input.gradeId??null,
      input.label,input.active,input.expectedVersion,input.idempotencyKey]);
}
export function getFuelWorksheet(pool: DatabasePool, input: FuelSession & {
  readonly businessDate: string; readonly gradeId: string; readonly tankId: string;
}): Promise<Record<string, unknown> | null> {
  return capability(pool,"SELECT bm.fuel_read_worksheet($1,$2,$3,$4::date,$5,$6) AS result",
    [input.sessionId,input.supportGrantId??null,input.locationId,input.businessDate,input.gradeId,input.tankId]);
}
export function discoverFuel(pool: DatabasePool, input: FuelSession & {
  readonly collection: FuelCollection; readonly businessDate?: string; readonly worksheetId?: string; readonly contributionId?: string;
  readonly limit?: number; readonly afterId?: string; readonly afterVersion?: number; readonly asOf?: string; readonly authority?: string;
}): Promise<FuelPage> {
  return capability(pool,"SELECT bm.fuel_discover($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11::timestamptz,$12) AS result",
    [input.sessionId,input.supportGrantId??null,input.locationId,input.collection,input.businessDate??null,input.worksheetId??null,
      input.contributionId??null,input.limit??50,input.afterId??null,input.afterVersion??null,input.asOf??null,input.authority??null]);
}

export interface FuelTankCapacity { readonly tank_id: string; readonly capacity_gallons: string; readonly version: number }
export interface FuelTankCapacities { readonly items: readonly FuelTankCapacity[]; readonly can_edit: boolean }

/** Tank sizes at the location (gallons). Anyone who can see Fuel reads them; owners and managers change them. */
export function getFuelTankCapacities(pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string }): Promise<FuelTankCapacities> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: FuelTankCapacities }>("SELECT bm.get_fuel_tank_capacities($1,$2) AS result",
      [input.sessionId, input.locationId]);
    const row = result.rows[0]?.result; if (row === undefined) throw new Error("Fuel tank sizes unavailable."); return row;
  });
}

export function setFuelTankCapacity(pool: DatabasePool, input: {
  readonly sessionId: string; readonly locationId: string; readonly tankId: string; readonly capacityGallons: string; readonly expectedVersion: number;
}): Promise<FuelTankCapacity> {
  if (!/^(?:0|[1-9][0-9]{0,7})(?:\.[0-9]{1,6})?$/u.test(input.capacityGallons) || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) {
    throw new TypeError("Fuel tank size is invalid.");
  }
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: FuelTankCapacity }>("SELECT bm.set_fuel_tank_capacity($1,$2,$3,$4::numeric,$5) AS result",
      [input.sessionId, input.locationId, input.tankId, input.capacityGallons, input.expectedVersion]);
    const row = result.rows[0]?.result; if (row === undefined) throw new Error("Fuel tank size unavailable."); return row;
  });
}

export interface FuelDayReading {
  readonly id: string; readonly version: number; readonly kind: "opening" | "delivery" | "sold" | "closing"; readonly gallons: string;
  readonly occurred_at: string; readonly author_id: string; readonly editable_until: string; readonly status: string;
}
export interface FuelDayColumn {
  readonly grade_id: string; readonly grade_label: string; readonly grade_version: number;
  readonly tank_id: string; readonly tank_label: string; readonly tanks_for_grade: number;
  readonly capacity_gallons: string | null; readonly capacity_version: number;
  readonly worksheet: { readonly id: string; readonly version: number; readonly coverage: "unconfirmed" | "confirmed" | "stale"; readonly coverage_id: string | null } | null;
  readonly readings: readonly FuelDayReading[];
}
export interface FuelDay { readonly business_date: string; readonly columns: readonly FuelDayColumn[]; readonly can_configure: boolean }
export interface FuelDayChange { readonly tank_id: string; readonly kind: "opening" | "delivery" | "closing"; readonly gallons: string }

/** The gas readings table for one business day in one read. */
export function getFuelDay(pool: DatabasePool, input: { readonly sessionId: string; readonly locationId: string; readonly businessDate: string }): Promise<FuelDay> {
  return capability(pool, "SELECT bm.fuel_day($1,$2,$3::date) AS result", [input.sessionId, input.locationId, input.businessDate]);
}

/** Saves the changed cells, the calculated Sales and the delivery confirmation in one transaction. */
export function saveFuelDay(pool: DatabasePool, input: {
  readonly sessionId: string; readonly locationId: string; readonly businessDate: string; readonly shiftAssignmentId: string | null;
  readonly changes: readonly FuelDayChange[]; readonly occurredAt: string; readonly reason: string; readonly idempotencyKey: string;
}): Promise<FuelDay> {
  return capability(pool, "SELECT bm.fuel_save_day($1,$2,$3::date,$4,$5::jsonb,$6::timestamptz,$7,$8) AS result",
    [input.sessionId, input.locationId, input.businessDate, input.shiftAssignmentId, JSON.stringify(input.changes),
      input.occurredAt, input.reason, input.idempotencyKey], { enforceLargeAmountCap: true });
}
