import { withApplicationTransaction, type DatabasePool } from "./pool.js";
import { applyLargeAmountConfirmation } from "./operations.js";
import type { FuelPage } from "./fuel.js";

export type LotteryAction = "create" | "correct" | "cancel";
export interface LotterySession { readonly sessionId: string; readonly supportGrantId?: string; readonly locationId: string }
export interface LotteryDay extends Record<string, unknown> {
  readonly business_date: string;
  readonly subtotal: { readonly currency: string; readonly minor_units: string };
  readonly currency_precision: number;
  readonly timezone: string;
  readonly expected_shift_ids: readonly string[];
  readonly missing_shift_ids: readonly string[];
  readonly contributions: readonly Record<string, unknown>[];
  readonly shifts: readonly Record<string, unknown>[];
}
async function capability<T>(pool: DatabasePool, sql: string, values: readonly unknown[], flags: { readonly largeAmountConfirmed?: boolean; readonly enforceLargeAmountCap?: boolean } = {}): Promise<T> {
  return withApplicationTransaction(pool, async client => {
    await applyLargeAmountConfirmation(client, flags);
    const result = await client.query<{result:T}>(sql, [...values]);
    if (result.rows[0] === undefined) throw new Error("Lottery capability returned no result.");
    return result.rows[0].result;
  });
}
export function configureLottery(pool: DatabasePool, input: LotterySession & {
  readonly enabled?: boolean; readonly expectedVersion?: number; readonly idempotencyKey?: string;
}): Promise<{enabled:boolean;version:number}> {
  return capability(pool,"SELECT bm.lottery_configuration($1,$2,$3,$4,$5,$6) AS result",
    [input.sessionId,input.supportGrantId??null,input.locationId,input.enabled??null,input.expectedVersion??null,input.idempotencyKey??null]);
}
export function getLotteryDay(pool: DatabasePool, input: LotterySession & {readonly businessDate:string}): Promise<LotteryDay> {
  return capability(pool,"SELECT bm.lottery_read_day($1,$2,$3,$4::date) AS result",
    [input.sessionId,input.supportGrantId??null,input.locationId,input.businessDate]);
}
export function mutateLottery(pool: DatabasePool, input: LotterySession & {
  readonly action:LotteryAction; readonly recordId?:string; readonly payload:Readonly<Record<string,unknown>>; readonly idempotencyKey:string;
  readonly largeAmountConfirmed?: boolean; readonly enforceLargeAmountCap?: boolean;
}): Promise<Record<string,unknown>> {
  return capability(pool,"SELECT bm.lottery_mutate($1,$2,$3,$4,$5,$6::jsonb,$7) AS result",
    [input.sessionId,input.supportGrantId??null,input.locationId,input.action,input.recordId??null,JSON.stringify(input.payload),input.idempotencyKey],{...(input.largeAmountConfirmed===undefined?{}:{largeAmountConfirmed:input.largeAmountConfirmed}),...(input.enforceLargeAmountCap===undefined?{}:{enforceLargeAmountCap:input.enforceLargeAmountCap})});
}
export function discoverLottery(pool: DatabasePool, input: {
  readonly sessionId:string; readonly supportGrantId?:string; readonly locationId?:string; readonly personal:boolean;
  readonly collection:"contributions"|"detail"|"revisions"; readonly contributionId?:string; readonly limit?:number;
  readonly afterId?:string; readonly afterVersion?:number; readonly asOf?:string; readonly authority?:string; readonly headVersion?:number;
}): Promise<FuelPage & {readonly head_version:number|null}> {
  return capability(pool,"SELECT bm.lottery_discover($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11,$12) AS result",
    [input.sessionId,input.supportGrantId??null,input.locationId??null,input.personal,input.collection,input.contributionId??null,input.limit??25,
      input.afterId??null,input.afterVersion??null,input.asOf??null,input.authority??null,input.headVersion??null]);
}
