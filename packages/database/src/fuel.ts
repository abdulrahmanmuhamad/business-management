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
