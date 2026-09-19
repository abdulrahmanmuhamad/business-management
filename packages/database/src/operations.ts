import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";

export const safeDropCategories = ["PNC Safe", "Reg Safe", "Liquid Cash"] as const;
export type SafeDropCategory = typeof safeDropCategories[number];

export interface ExactMoney {
  readonly currency: string;
  /** Decimal integer text. Never coerce this value to a JavaScript number. */
  readonly minorUnits: string;
}

export interface SafeDropProjection {
  readonly id: string;
  readonly tenantId: string;
  readonly locationId: string;
  readonly version: number;
  readonly originalAuthorId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly occurredAt: string;
  readonly businessDate: string;
  readonly shiftAssignmentId: string | null;
  readonly editableUntil: string;
  readonly sourceKind: "manual" | "validated_import";
  readonly status: "active" | "cancelled";
  readonly economicEventId: string | null;
  readonly notes: string;
  readonly evidenceIds: readonly string[];
  readonly category: SafeDropCategory;
  readonly amount: ExactMoney;
  readonly pncMachineId: string | null;
}

export interface SafeDropCreateResult extends SafeDropProjection {
  readonly auditId: string;
  readonly outboxEventId: string;
  readonly commandId: string;
}

export interface SafeDropBusinessDay {
  readonly id: string;
  readonly version: number;
  readonly businessDate: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly timezone: string;
  readonly businessDayCutoff: string;
  readonly currency: string;
  readonly minorUnitPrecision: number;
  readonly locationConfigurationVersion: number;
}

export interface SafeDropTotals {
  readonly businessDate: string;
  readonly asOf: string;
  readonly snapshotId: string;
  readonly pncSafe: ExactMoney;
  readonly regSafe: ExactMoney;
  readonly liquidCash: ExactMoney;
  readonly total: ExactMoney;
}

export interface SafeDropKeyset {
  readonly occurredAt: string;
  readonly recordId: string;
}

export interface SafeDropPage {
  readonly businessDay: SafeDropBusinessDay;
  readonly snapshotId: string;
  readonly asOf: string;
  readonly items: readonly SafeDropProjection[];
  readonly hasMore: boolean;
  readonly nextKey: SafeDropKeyset | null;
  readonly totals: SafeDropTotals;
}

export interface OperationsSessionContext {
  readonly sessionId: string;
  readonly supportGrantId?: string;
}

export interface CreateSafeDropInput extends OperationsSessionContext {
  readonly locationId: string;
  readonly occurredAt: string;
  readonly shiftAssignmentId?: string | null;
  readonly notes?: string;
  readonly evidenceIds?: readonly string[];
  readonly category: SafeDropCategory;
  readonly amount: ExactMoney;
  readonly pncMachineId: string | null;
  readonly idempotencyKey: string;
}

export interface GetSafeDropInput extends OperationsSessionContext {
  readonly locationId: string;
  readonly recordId: string;
}

export interface SafeDropContinuation {
  readonly snapshotId: string;
  readonly asOf: string;
  readonly after?: SafeDropKeyset;
}

export interface ListSafeDropsInput extends OperationsSessionContext {
  readonly locationId: string;
  readonly businessDate: string;
  readonly limit?: number;
  readonly continuation?: SafeDropContinuation;
}

export interface ValidatedSafeDropCreate {
  readonly sourceUtcOffsetMinutes: number;
  readonly notes: string;
  readonly evidenceIds: readonly string[];
}

const maximumMoneyMinorUnits = 9_223_372_036_854_775_807n;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(Z|([+-])(\d{2}):(\d{2}))$/u;

function assertUuid(value: string, field: string): void {
  if (!uuidPattern.test(value)) throw new TypeError(`${field} must be a UUID.`);
}

function assertInstant(value: string, field: string): RegExpExecArray {
  const match = instantPattern.exec(value);
  if (match === null || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`${field} must be an RFC 3339 instant with an explicit offset.`);
  }
  return match;
}

function sourceUtcOffsetMinutes(value: string): number {
  const match = assertInstant(value, "occurredAt");
  if (match[1] === "Z") return 0;
  const hours = Number(match[3]);
  const minutes = Number(match[4]);
  if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) {
    throw new TypeError("occurredAt UTC offset is outside the RFC 3339 range.");
  }
  const magnitude = hours * 60 + minutes;
  return match[2] === "-" ? -magnitude : magnitude;
}

function assertExactMoney(amount: ExactMoney): void {
  if (!/^[A-Z]{3}$/u.test(amount.currency)) {
    throw new TypeError("amount.currency must be a three-letter uppercase currency code.");
  }
  if (!/^[1-9][0-9]{0,18}$/u.test(amount.minorUnits)) {
    throw new TypeError("amount.minorUnits must be positive decimal integer text.");
  }
  if (BigInt(amount.minorUnits) > maximumMoneyMinorUnits) {
    throw new RangeError("amount.minorUnits exceeds the exact storage bound.");
  }
}

export function validateSafeDropCreateInput(input: CreateSafeDropInput): ValidatedSafeDropCreate {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  assertUuid(input.locationId, "locationId");
  if (input.shiftAssignmentId !== undefined && input.shiftAssignmentId !== null) {
    assertUuid(input.shiftAssignmentId, "shiftAssignmentId");
  }
  if (!safeDropCategories.includes(input.category)) throw new TypeError("category is invalid.");
  if ((input.category === "PNC Safe") !== (input.pncMachineId !== null)) {
    throw new TypeError("PNC Safe requires one machine; other categories require null.");
  }
  if (input.pncMachineId !== null) assertUuid(input.pncMachineId, "pncMachineId");
  assertExactMoney(input.amount);
  const notes = input.notes ?? "";
  if (notes.length > 4000) throw new TypeError("notes exceeds 4000 characters.");
  const evidenceIds = [...(input.evidenceIds ?? [])];
  if (evidenceIds.length > 20) throw new TypeError("evidenceIds exceeds 20 entries.");
  for (const evidenceId of evidenceIds) assertUuid(evidenceId, "evidenceId");
  if (new Set(evidenceIds).size !== evidenceIds.length) {
    throw new TypeError("evidenceIds must be unique.");
  }
  if (input.idempotencyKey.trim().length === 0 || input.idempotencyKey.length > 200) {
    throw new TypeError("idempotencyKey must contain 1 to 200 characters.");
  }
  return { sourceUtcOffsetMinutes: sourceUtcOffsetMinutes(input.occurredAt), notes, evidenceIds };
}

function assertBusinessDate(value: string): void {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (match === null) throw new TypeError("businessDate must use YYYY-MM-DD.");
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (date.toISOString().slice(0, 10) !== value) throw new TypeError("businessDate is invalid.");
}

async function selectJson<T>(
  client: TenantClient,
  statement: string,
  parameters: readonly unknown[]
): Promise<T> {
  const result = await client.query<{ result: T }>(statement, [...parameters]);
  const value = result.rows[0]?.result;
  if (value === undefined) throw new Error("Operations database capability returned no result.");
  return value;
}

export function createSafeDrop(
  pool: DatabasePool,
  input: CreateSafeDropInput
): Promise<SafeDropCreateResult> {
  const validated = validateSafeDropCreateInput(input);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    `SELECT bm.create_safe_drop(
       $1,$2,$3,$4::timestamptz,$5::smallint,$6,$7,$8::uuid[],$9,$10,$11,$12,$13
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.occurredAt,
      validated.sourceUtcOffsetMinutes, input.shiftAssignmentId ?? null, validated.notes,
      [...validated.evidenceIds], input.category, input.amount.currency,
      input.amount.minorUnits, input.pncMachineId, input.idempotencyKey]
  ));
}

export function getSafeDrop(
  pool: DatabasePool,
  input: GetSafeDropInput
): Promise<SafeDropProjection | null> {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  assertUuid(input.locationId, "locationId");
  assertUuid(input.recordId, "recordId");
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: SafeDropProjection | null }>(
      "SELECT bm.get_safe_drop($1,$2,$3,$4) AS result",
      [input.sessionId, input.supportGrantId ?? null, input.locationId, input.recordId]
    );
    return result.rows[0]?.result ?? null;
  });
}

export function listSafeDrops(
  pool: DatabasePool,
  input: ListSafeDropsInput
): Promise<SafeDropPage> {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  assertUuid(input.locationId, "locationId");
  assertBusinessDate(input.businessDate);
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError("limit must be an integer from 1 through 100.");
  }
  const continuation = input.continuation;
  if (continuation !== undefined) {
    assertUuid(continuation.snapshotId, "snapshotId");
    assertInstant(continuation.asOf, "asOf");
    if (continuation.after !== undefined) {
      assertInstant(continuation.after.occurredAt, "after.occurredAt");
      assertUuid(continuation.after.recordId, "after.recordId");
    }
  }
  return withApplicationTransaction(pool, (client) => selectJson(client,
    `SELECT bm.list_safe_drops(
       $1,$2,$3,$4::date,$5,$6::timestamptz,$7::timestamptz,$8,$9
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.businessDate,
      continuation?.snapshotId ?? null, continuation?.asOf ?? null,
      continuation?.after?.occurredAt ?? null, continuation?.after?.recordId ?? null, limit]
  ));
}
