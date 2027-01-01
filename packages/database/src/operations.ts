import { entryForPerson } from "./virtual-employees.js";
import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";
import { isPayoutPurpose, isSafeDropCategory, normalizePermanentVendorName, type AddedCategory } from "@bm/domain";

export const safeDropCategories = ["PNC Safe", "Reg Safe", "Liquid Cash"] as const;
export type SafeDropCategory = typeof safeDropCategories[number] | AddedCategory;
export const operationStatusFilters = ["active", "cancelled", "all"] as const;
export type OperationStatusFilter = typeof operationStatusFilters[number];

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
  /** PNC Safe only: the PNC day the drop counts on (migration 274), and whether a person chose it. */
  readonly pncDay?: string | null;
  readonly pncDayChosen?: boolean;
  readonly revisionId?: string;
  readonly revisionNumber?: number;
  readonly correctionDeadlineAt?: string;
  readonly isActiveForOperationalTotals?: boolean;
  readonly cancellation?: { readonly cancelledAt: string; readonly cancelledBy: string; readonly reason: string };
  readonly capabilities?: { readonly canCorrect: boolean; readonly canCancel: boolean };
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
  /** Set only by the web layer for managers, partners and owners who confirmed an amount above the location cap. */
  readonly largeAmountConfirmed?: boolean;
  /** The web layer always sets this so requests arriving through the application are capped. */
  readonly enforceLargeAmountCap?: boolean;
  readonly sessionId: string;
  readonly supportGrantId?: string;
}

export interface CreateSafeDropInput extends OperationsSessionContext {
  readonly locationId: string;
  /** The virtual employee this entry is for (migration 291). */
  readonly forEmployee?: string;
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
  readonly status?: OperationStatusFilter;
  readonly continuation?: SafeDropContinuation;
}

export interface SafeDropExpectedCurrent {
  readonly expectedVersion?: number;
  readonly expectedRevisionId?: string;
}

export interface SafeDropCorrectionInput extends OperationsSessionContext, SafeDropExpectedCurrent {
  readonly locationId: string;
  readonly recordId: string;
  readonly occurredAt: string;
  readonly notes?: string;
  readonly evidenceIds?: readonly string[];
  readonly category: SafeDropCategory;
  readonly amount: ExactMoney;
  readonly pncMachineId: string | null;
  /** The PNC day the person chose; null when nothing was chosen (refused if the entry becomes PNC). Left out by callers that don't ask. */
  readonly pncDay?: string | null;
  readonly idempotencyKey: string;
}

export interface SafeDropCancellationInput extends OperationsSessionContext, SafeDropExpectedCurrent {
  readonly locationId: string;
  readonly recordId: string;
  readonly cancellationReason: string;
  readonly idempotencyKey: string;
}

export interface SafeDropRevision {
  readonly revision_id: string;
  readonly revision_number: number;
  readonly version: number;
  readonly committed_at: string;
  readonly transition: "created" | "corrected" | "cancelled";
  readonly actor: { readonly id: string; readonly kind: "user" | "support" | "service" };
  readonly safe_drop: SafeDropProjection;
}

export interface SafeDropMutationResult {
  readonly safeDrop: SafeDropProjection;
  readonly revision: SafeDropRevision;
}

export interface SafeDropRevisionPage {
  readonly items: readonly SafeDropRevision[];
  readonly nextRevisionNumber: number | null;
}

export interface ListSafeDropRevisionsInput extends OperationsSessionContext {
  readonly locationId: string;
  readonly recordId: string;
  readonly afterRevisionNumber?: number;
  readonly limit?: number;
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
  if (!isSafeDropCategory(input.category)) throw new TypeError("category is invalid.");
  if (input.category !== "PNC Safe" && input.pncMachineId !== null) {
    throw new TypeError("Only PNC Safe permits a machine assertion.");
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
  try {
    const result = await client.query<{ result: T }>(statement, [...parameters]);
    const value = result.rows[0]?.result;
    if (value === undefined) throw new Error("Operations database capability returned no result.");
    return value;
  } catch (error) {
    throw classifyOperationsConflict(error) ?? error;
  }
}


export async function applyLargeAmountConfirmation(
  client: { query: (sql: string, values?: unknown[]) => Promise<unknown> },
  input: { readonly largeAmountConfirmed?: boolean; readonly enforceLargeAmountCap?: boolean }
): Promise<void> {
  if (input.enforceLargeAmountCap !== true) return;
  await client.query("SELECT set_config('bm.large_amount_mode',$1,true)", [input.largeAmountConfirmed === true ? "confirmed" : "enforce"]);
}

export class LargeAmountConfirmationRequiredError extends Error {
  readonly code = "BM_LARGE_AMOUNT";
  constructor() { super("This amount is above the location limit and needs manager or owner confirmation."); this.name = "LargeAmountConfirmationRequiredError"; }
}

export function isLargeAmountConfirmationRequired(error: unknown): boolean {
  return error !== null && typeof error === "object" && "constraint" in error &&
    (error as { constraint?: unknown }).constraint === "large_amount_confirmation_required";
}

export type OperationsConflictKind = "STATE_CONFLICT" | "IDEMPOTENCY_CONFLICT";

export class OperationsConflictError extends Error {
  readonly code = "BM409";

  constructor(readonly conflictKind: OperationsConflictKind) {
    super("Operations conflict.");
    this.name = "OperationsConflictError";
  }
}

/** Translate only reviewed, structured PostgreSQL discriminants; never inspect message text. */
export function classifyOperationsConflict(error: unknown): OperationsConflictError | undefined {
  if (error === null || typeof error !== "object" || !("code" in error) ||
      !("constraint" in error) || error.code !== "BM409") return undefined;
  if (error.constraint === "permanent_vendor_normalized_name_state_conflict") {
    return new OperationsConflictError("STATE_CONFLICT");
  }
  if (error.constraint === "payout_current_head_state_conflict") {
    return new OperationsConflictError("STATE_CONFLICT");
  }
  if (error.constraint === "safe_drop_current_head_state_conflict") {
    return new OperationsConflictError("STATE_CONFLICT");
  }
  if (error.constraint === "operations_idempotency_conflict") {
    return new OperationsConflictError("IDEMPOTENCY_CONFLICT");
  }
  return undefined;
}

export function createSafeDrop(
  pool: DatabasePool,
  input: CreateSafeDropInput
): Promise<SafeDropCreateResult> {
  const validated = validateSafeDropCreateInput(input);
  return withApplicationTransaction(pool, async (client) => {
    await entryForPerson(client, input);
    await applyLargeAmountConfirmation(client, input);
    return selectJson(client,
    `SELECT bm.create_safe_drop(
       $1,$2,$3,$4::timestamptz,$5::smallint,$6,$7,$8::uuid[],$9,$10,$11,$12,$13
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.occurredAt,
      validated.sourceUtcOffsetMinutes, input.shiftAssignmentId ?? null, validated.notes,
      [...validated.evidenceIds], input.category, input.amount.currency,
      input.amount.minorUnits, input.pncMachineId, input.idempotencyKey]
  );
  });
}

function assertSafeDropExpectedCurrent(input: SafeDropExpectedCurrent): void {
  const hasVersion = input.expectedVersion !== undefined;
  const hasRevision = input.expectedRevisionId !== undefined;
  if (hasVersion === hasRevision) {
    throw new TypeError("Exactly one of expectedVersion or expectedRevisionId is required.");
  }
  if (input.expectedVersion !== undefined &&
      (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1)) {
    throw new TypeError("expectedVersion must be a positive integer.");
  }
  if (input.expectedRevisionId !== undefined) assertUuid(input.expectedRevisionId, "expectedRevisionId");
}

export function correctSafeDrop(
  pool: DatabasePool,
  input: SafeDropCorrectionInput
): Promise<SafeDropMutationResult> {
  assertUuid(input.recordId, "recordId");
  assertSafeDropExpectedCurrent(input);
  const validated = validateSafeDropCreateInput(input);
  const asksPncDay = input.pncDay !== undefined;
  if (input.pncDay !== undefined && input.pncDay !== null && !/^\d{4}-\d{2}-\d{2}$/u.test(input.pncDay)) throw new TypeError("pncDay must be a date.");
  return withApplicationTransaction(pool, async (client) => {
    await applyLargeAmountConfirmation(client, input);
    return selectJson(client,
    `SELECT bm.correct_safe_drop(
       $1,$2,$3,$4,$5,$6,$7::timestamptz,$8::smallint,$9,$10::uuid[],$11,$12,$13,$14,$15${asksPncDay ? ",$16::date" : ""}
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.recordId,
      input.expectedVersion ?? null, input.expectedRevisionId ?? null, input.occurredAt,
      validated.sourceUtcOffsetMinutes, validated.notes, [...validated.evidenceIds],
      input.category, input.amount.currency, input.amount.minorUnits, input.pncMachineId,
      input.idempotencyKey, ...(asksPncDay ? [input.pncDay] : [])]
  );
  });
}

export function cancelSafeDrop(
  pool: DatabasePool,
  input: SafeDropCancellationInput
): Promise<SafeDropMutationResult> {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  assertUuid(input.locationId, "locationId");
  assertUuid(input.recordId, "recordId");
  assertSafeDropExpectedCurrent(input);
  const reason = input.cancellationReason.trim();
  if (reason.length === 0 || reason.length > 4000) {
    throw new TypeError("cancellationReason must contain 1 to 4000 nonblank characters.");
  }
  if (input.idempotencyKey.trim().length === 0 || input.idempotencyKey.length > 200) {
    throw new TypeError("idempotencyKey must contain 1 to 200 characters.");
  }
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.cancel_safe_drop($1,$2,$3,$4,$5,$6,$7,$8) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.recordId,
      input.expectedVersion ?? null, input.expectedRevisionId ?? null, reason, input.idempotencyKey]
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
  const status = input.status ?? "active";
  if (!operationStatusFilters.includes(status)) throw new TypeError("status is invalid.");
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
       $1,$2,$3,$4::date,$5,$6,$7::timestamptz,$8::timestamptz,$9,$10
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.businessDate,
      status, continuation?.snapshotId ?? null, continuation?.asOf ?? null,
      continuation?.after?.occurredAt ?? null, continuation?.after?.recordId ?? null, limit]
  ));
}

export function listSafeDropRevisions(
  pool: DatabasePool,
  input: ListSafeDropRevisionsInput
): Promise<SafeDropRevisionPage | null> {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  assertUuid(input.locationId, "locationId"); assertUuid(input.recordId, "recordId");
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError("limit must be an integer from 1 through 100.");
  }
  if (input.afterRevisionNumber !== undefined &&
      (!Number.isSafeInteger(input.afterRevisionNumber) || input.afterRevisionNumber < 1)) {
    throw new TypeError("afterRevisionNumber must be a positive integer.");
  }
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: SafeDropRevisionPage | null }>(
      "SELECT bm.list_safe_drop_revisions($1,$2,$3,$4,$5,$6) AS result",
      [input.sessionId, input.supportGrantId ?? null, input.locationId, input.recordId,
        input.afterRevisionNumber ?? null, limit]
    );
    return result.rows[0]?.result ?? null;
  });
}

export const payoutMethods = ["Cash", "Check"] as const;
export type PayoutMethod = typeof payoutMethods[number];
export const payoutPurposes = ["Vendor", "Payroll", "Owner Expense"] as const;
export type PayoutPurpose = typeof payoutPurposes[number] | AddedCategory;

export type PayoutVendorChoice =
  | { readonly kind: "permanent"; readonly vendorId: string }
  | { readonly kind: "other"; readonly otherName: string };
export type PayoutVendorProjection =
  | { readonly vendorId: string }
  | { readonly otherName: string };

export interface PayoutFullCancellationSummary {
  readonly cancelledAt: string;
  readonly cancelledBy: string;
  readonly reason: string;
}

export interface PayoutRedactedCancellationSummary {
  readonly cancelledAt: string;
  readonly cancelledBy: string;
}

interface PayoutProjectionCommon {
  readonly id: string;
  readonly tenantId: string;
  readonly locationId: string;
  readonly version: number;
  readonly revisionId?: string;
  readonly revisionNumber?: number;
  readonly originalAuthorId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly occurredAt: string;
  readonly businessDate: string;
  readonly shiftAssignmentId: string | null;
  readonly editableUntil: string;
  readonly correctionDeadlineAt?: string;
  readonly sourceKind: "manual" | "validated_import";
  readonly status: "active" | "cancelled";
  readonly isActiveForOperationalTotals?: boolean;
  readonly economicEventId: string | null;
  readonly method: PayoutMethod;
}

export interface PayoutFullProjection extends PayoutProjectionCommon {
  readonly projection: "authorized";
  readonly purpose: PayoutPurpose;
  readonly amount: ExactMoney;
  readonly notes: string;
  readonly evidenceIds: readonly string[];
  readonly vendor?: PayoutVendorProjection;
  readonly invoiceNumber?: string;
  readonly checkNumber?: string;
  readonly paySubjectId?: string;
  readonly cancellation?: PayoutFullCancellationSummary;
}

export interface PayoutCreatorAmountProjection extends PayoutProjectionCommon {
  readonly projection: "creator_amount";
  readonly purpose: "Payroll";
  readonly amount: ExactMoney;
  readonly cancellation?: PayoutRedactedCancellationSummary;
}

export interface PayoutRestrictedProjection {
  readonly projection: "restricted";
  readonly id: string;
  readonly version: number;
  readonly originalAuthorId: string;
  readonly businessDate: string;
  readonly status: "active" | "cancelled";
  readonly purpose: "Payroll";
}

export type PayoutProjection =
  | PayoutFullProjection
  | PayoutCreatorAmountProjection
  | PayoutRestrictedProjection;

export interface PayoutExpectedCurrent {
  readonly expectedVersion?: number;
  readonly expectedRevisionId?: string;
}

export interface PayoutCorrectionInput extends OperationsSessionContext, PayoutExpectedCurrent {
  readonly locationId: string;
  readonly recordId: string;
  readonly occurredAt: string;
  readonly notes?: string;
  readonly evidenceIds?: readonly string[];
  readonly method: PayoutMethod;
  readonly purpose: PayoutPurpose;
  readonly amount: ExactMoney;
  readonly vendor?: PayoutVendorChoice;
  readonly invoiceNumber?: string;
  readonly checkNumber?: string;
  readonly paySubjectId?: string;
  /** Server-only record binding for the authenticated personal evidence path. */
  readonly personalEvidenceRecordId?: string;
  readonly idempotencyKey: string;
}

export interface PayoutCancellationInput extends OperationsSessionContext, PayoutExpectedCurrent {
  readonly locationId: string;
  readonly recordId: string;
  readonly cancellationReason: string;
  readonly idempotencyKey: string;
}

export interface PayoutRevisionActor {
  readonly id: string;
  readonly kind: "user" | "support" | "service";
}

export interface PayoutRevision {
  readonly revision_id: string;
  readonly revision_number: number;
  readonly version: number;
  readonly committed_at: string;
  readonly transition: "created" | "corrected" | "cancelled";
  readonly actor: PayoutRevisionActor;
  readonly payout: PayoutFullProjection | PayoutCreatorAmountProjection;
}

export interface PayoutMutationResult {
  readonly payout: PayoutProjection;
  readonly revision: PayoutRevision;
}

export interface PayoutRevisionPage {
  readonly items: readonly PayoutRevision[];
  readonly nextRevisionNumber: number | null;
}

export interface ListPayoutRevisionsInput extends OperationsSessionContext {
  readonly locationId: string;
  readonly recordId: string;
  readonly afterRevisionNumber?: number;
  readonly limit?: number;
}

export interface CreatePayoutInput extends OperationsSessionContext {
  readonly locationId: string;
  /** The virtual employee this entry is for (migration 291). */
  readonly forEmployee?: string;
  readonly occurredAt: string;
  readonly shiftAssignmentId?: string | null;
  readonly notes?: string;
  readonly evidenceIds?: readonly string[];
  readonly method: PayoutMethod;
  readonly purpose: PayoutPurpose;
  readonly amount: ExactMoney;
  readonly vendor?: PayoutVendorChoice;
  readonly invoiceNumber?: string;
  readonly checkNumber?: string;
  readonly paySubjectId?: string;
  readonly idempotencyKey: string;
}

export interface ValidatedPayoutCreate {
  readonly sourceUtcOffsetMinutes: number;
  readonly notes: string;
  readonly evidenceIds: readonly string[];
  readonly vendorId: string | null;
  readonly otherVendorName: string | null;
  readonly invoiceNumber: string | null;
  readonly checkNumber: string | null;
  readonly paySubjectId: string | null;
}

function normalizedOptionalText(
  value: string | undefined,
  field: string,
  maximumLength: number
): string | null {
  if (value === undefined) return null;
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > maximumLength) {
    throw new TypeError(`${field} must contain 1 to ${maximumLength} nonblank characters.`);
  }
  return normalized;
}

function assertPayoutIdempotencyKey(value: string): void {
  if (value.trim().length === 0 || value.length > 128) {
    throw new TypeError("idempotencyKey must contain 1 to 128 characters.");
  }
}

export function validatePayoutCreateInput(input: CreatePayoutInput): ValidatedPayoutCreate {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  assertUuid(input.locationId, "locationId");
  if (input.shiftAssignmentId !== undefined && input.shiftAssignmentId !== null) {
    assertUuid(input.shiftAssignmentId, "shiftAssignmentId");
  }
  if (!payoutMethods.includes(input.method)) throw new TypeError("method is invalid.");
  if (!isPayoutPurpose(input.purpose)) throw new TypeError("purpose is invalid.");
  assertExactMoney(input.amount);
  const notes = input.notes ?? "";
  if (notes.length > 4000) throw new TypeError("notes exceeds 4000 characters.");
  const evidenceIds = [...new Set(input.evidenceIds ?? [])].sort();
  if (evidenceIds.length > 20) throw new TypeError("evidenceIds exceeds 20 entries.");
  for (const evidenceId of evidenceIds) assertUuid(evidenceId, "evidenceId");
  const invoiceNumber = normalizedOptionalText(input.invoiceNumber, "invoiceNumber", 120);
  const checkNumber = normalizedOptionalText(input.checkNumber, "checkNumber", 80);
  if (input.method === "Cash" && checkNumber !== null) {
    throw new TypeError("checkNumber is only valid for Check payouts.");
  }
  let vendorId: string | null = null;
  let otherVendorName: string | null = null;
  if (input.vendor?.kind === "permanent") {
    assertUuid(input.vendor.vendorId, "vendor.vendorId");
    vendorId = input.vendor.vendorId;
  } else if (input.vendor?.kind === "other") {
    otherVendorName = normalizedOptionalText(input.vendor.otherName, "vendor.otherName", 200);
  } else if (input.vendor !== undefined) {
    throw new TypeError("vendor choice is invalid.");
  }
  if (input.purpose === "Vendor") {
    if ((vendorId === null) === (otherVendorName === null)) {
      throw new TypeError("Vendor payout requires exactly one permanent vendor or Other name.");
    }
    if (invoiceNumber === null) throw new TypeError("Vendor payout requires invoiceNumber.");
  } else if (vendorId !== null || otherVendorName !== null) {
    throw new TypeError("vendor is only valid for Vendor payouts.");
  }
  const paySubjectId = input.paySubjectId ?? null;
  if (paySubjectId !== null) assertUuid(paySubjectId, "paySubjectId");
  if ((input.purpose === "Payroll") !== (paySubjectId !== null)) {
    throw new TypeError("paySubjectId is required only for Payroll payouts.");
  }
  assertPayoutIdempotencyKey(input.idempotencyKey);
  return {
    sourceUtcOffsetMinutes: sourceUtcOffsetMinutes(input.occurredAt),
    notes,
    evidenceIds,
    vendorId,
    otherVendorName,
    invoiceNumber,
    checkNumber,
    paySubjectId
  };
}

function assertExpectedCurrent(input: PayoutExpectedCurrent): void {
  const hasVersion = input.expectedVersion !== undefined;
  const hasRevision = input.expectedRevisionId !== undefined;
  if (hasVersion === hasRevision) {
    throw new TypeError("Exactly one of expectedVersion or expectedRevisionId is required.");
  }
  if (input.expectedVersion !== undefined &&
      (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1)) {
    throw new TypeError("expectedVersion must be a positive integer.");
  }
  if (input.expectedRevisionId !== undefined) {
    assertUuid(input.expectedRevisionId, "expectedRevisionId");
  }
}

export function validatePayoutCorrectionInput(input: PayoutCorrectionInput): ValidatedPayoutCreate {
  assertUuid(input.recordId, "recordId");
  assertExpectedCurrent(input);
  return validatePayoutCreateInput(input);
}

function validatePayoutCancellationInput(input: PayoutCancellationInput): string {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  assertUuid(input.locationId, "locationId");
  assertUuid(input.recordId, "recordId");
  assertExpectedCurrent(input);
  const reason = input.cancellationReason.trim();
  if (reason.length === 0 || reason.length > 4000) {
    throw new TypeError("cancellationReason must contain 1 to 4000 nonblank characters.");
  }
  assertPayoutIdempotencyKey(input.idempotencyKey);
  return reason;
}

export function createPayout(
  pool: DatabasePool,
  input: CreatePayoutInput
): Promise<PayoutProjection> {
  const validated = validatePayoutCreateInput(input);
  return withApplicationTransaction(pool, async (client) => {
    await entryForPerson(client, input);
    await applyLargeAmountConfirmation(client, input);
    return selectJson(client,
    `SELECT bm.create_payout(
       $1,$2,$3,$4::timestamptz,$5::smallint,$6,$7,$8::uuid[],$9,$10,$11,$12,
       $13,$14,$15,$16,$17,$18
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.occurredAt,
      validated.sourceUtcOffsetMinutes, input.shiftAssignmentId ?? null, validated.notes,
      [...validated.evidenceIds], input.method, input.purpose, input.amount.currency,
      input.amount.minorUnits, validated.vendorId, validated.otherVendorName,
      validated.invoiceNumber, validated.checkNumber, validated.paySubjectId,
      input.idempotencyKey]
  );
  });
}

export function correctPayout(
  pool: DatabasePool,
  input: PayoutCorrectionInput
): Promise<PayoutMutationResult> {
  const validated = validatePayoutCorrectionInput(input);
  if (input.personalEvidenceRecordId !== undefined) {
    assertUuid(input.personalEvidenceRecordId, "personalEvidenceRecordId");
    if (input.personalEvidenceRecordId !== input.recordId) {
      throw new TypeError("personalEvidenceRecordId must match recordId.");
    }
  }
  return withApplicationTransaction(pool, async (client) => {
    await applyLargeAmountConfirmation(client, input);
    if (input.personalEvidenceRecordId !== undefined) {
      await client.query("SELECT set_config('app.personal_entry_record_id',$1,true)", [
        input.personalEvidenceRecordId
      ]);
    }
    return selectJson(client, `SELECT bm.correct_payout(
       $1,$2,$3,$4,$5,$6,$7::timestamptz,$8::smallint,$9,$10::uuid[],$11,$12,
       $13,$14,$15,$16,$17,$18,$19,$20
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.recordId,
      input.expectedVersion ?? null, input.expectedRevisionId ?? null, input.occurredAt,
      validated.sourceUtcOffsetMinutes, validated.notes, [...validated.evidenceIds],
      input.method, input.purpose, input.amount.currency, input.amount.minorUnits,
      validated.vendorId, validated.otherVendorName, validated.invoiceNumber,
      validated.checkNumber, validated.paySubjectId, input.idempotencyKey]
    );
  });
}

export function cancelPayout(
  pool: DatabasePool,
  input: PayoutCancellationInput
): Promise<PayoutMutationResult> {
  const reason = validatePayoutCancellationInput(input);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.cancel_payout($1,$2,$3,$4,$5,$6,$7,$8) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.recordId,
      input.expectedVersion ?? null, input.expectedRevisionId ?? null, reason,
      input.idempotencyKey]
  ));
}

export interface GetPayoutInput extends OperationsSessionContext {
  readonly locationId: string;
  readonly recordId: string;
}

export function getPayout(
  pool: DatabasePool,
  input: GetPayoutInput
): Promise<PayoutProjection | null> {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  assertUuid(input.locationId, "locationId");
  assertUuid(input.recordId, "recordId");
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: PayoutProjection | null }>(
      "SELECT bm.get_payout($1,$2,$3,$4) AS result",
      [input.sessionId, input.supportGrantId ?? null, input.locationId, input.recordId]
    );
    return result.rows[0]?.result ?? null;
  });
}

export interface PayoutKeyset {
  readonly occurredAt: string;
  readonly recordId: string;
}

export interface PayoutTraversalContinuation {
  readonly snapshotId: string;
  readonly asOf: string;
  readonly after?: PayoutKeyset;
}

export interface ListPayoutsInput extends OperationsSessionContext {
  readonly locationId: string;
  readonly businessDate: string;
  readonly limit?: number;
  readonly status?: OperationStatusFilter;
  readonly continuation?: PayoutTraversalContinuation;
  /** @deprecated Migration-034 compatibility only; new callers use continuation. */
  readonly after?: PayoutKeyset;
}

export interface PayoutPage {
  readonly snapshotId: string;
  readonly asOf: string;
  readonly items: readonly PayoutProjection[];
  readonly hasMore: boolean;
  readonly nextKey: PayoutKeyset | null;
}

export function listPayouts(
  pool: DatabasePool,
  input: ListPayoutsInput
): Promise<PayoutPage> {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  assertUuid(input.locationId, "locationId");
  assertBusinessDate(input.businessDate);
  const status = input.status ?? "active";
  if (!operationStatusFilters.includes(status)) throw new TypeError("status is invalid.");
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError("limit must be an integer from 1 through 100.");
  }
  if (input.continuation !== undefined) {
    assertUuid(input.continuation.snapshotId, "continuation.snapshotId");
    assertInstant(input.continuation.asOf, "continuation.asOf");
    if (input.continuation.after !== undefined) {
      assertInstant(input.continuation.after.occurredAt, "continuation.after.occurredAt");
      assertUuid(input.continuation.after.recordId, "continuation.after.recordId");
    }
  }
  if (input.after !== undefined) {
    assertInstant(input.after.occurredAt, "after.occurredAt");
    assertUuid(input.after.recordId, "after.recordId");
  }
  if (input.after !== undefined && input.continuation === undefined) {
    if (status !== "active") {
      throw new TypeError("Legacy payout continuation supports only the active status filter.");
    }
    const after = input.after;
    return withApplicationTransaction(pool, async (client) => {
      const legacy = await selectJson<Omit<PayoutPage, "snapshotId" | "asOf">>(client,
        "SELECT bm.list_payouts($1,$2,$3,$4::date,$5::timestamptz,$6,$7) AS result",
        [input.sessionId, input.supportGrantId ?? null, input.locationId,
          input.businessDate, after.occurredAt, after.recordId, limit]
      );
      return {
        snapshotId: "00000000-0000-5000-8000-000000000000",
        asOf: after.occurredAt,
        ...legacy
      };
    });
  }
  if (status === "active") {
    return withApplicationTransaction(pool, (client) => selectJson(client,
      `SELECT bm.list_payouts_frozen(
         $1,$2,$3,$4::date,$5,$6::timestamptz,$7::timestamptz,$8,$9
       ) AS result`,
      [input.sessionId, input.supportGrantId ?? null, input.locationId,
        input.businessDate, input.continuation?.snapshotId ?? null,
        input.continuation?.asOf ?? null, input.continuation?.after?.occurredAt ?? null,
        input.continuation?.after?.recordId ?? null, limit]
    ));
  }
  return withApplicationTransaction(pool, (client) => selectJson(client,
    `SELECT bm.list_payouts_frozen(
       $1,$2,$3,$4::date,$5,$6,$7::timestamptz,$8::timestamptz,$9,$10
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId,
      input.businessDate, status, input.continuation?.snapshotId ?? null,
      input.continuation?.asOf ?? null,
      input.continuation?.after?.occurredAt ?? null,
      input.continuation?.after?.recordId ?? null, limit]
  ));
}

export function listPayoutRevisions(
  pool: DatabasePool,
  input: ListPayoutRevisionsInput
): Promise<PayoutRevisionPage | null> {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  assertUuid(input.locationId, "locationId");
  assertUuid(input.recordId, "recordId");
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError("limit must be an integer from 1 through 100.");
  }
  if (input.afterRevisionNumber !== undefined &&
      (!Number.isSafeInteger(input.afterRevisionNumber) || input.afterRevisionNumber < 1)) {
    throw new TypeError("afterRevisionNumber must be a positive integer.");
  }
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: PayoutRevisionPage | null }>(
      "SELECT bm.list_payout_revisions($1,$2,$3,$4,$5,$6) AS result",
      [input.sessionId, input.supportGrantId ?? null, input.locationId, input.recordId,
        input.afterRevisionNumber ?? null, limit]
    );
    return result.rows[0]?.result ?? null;
  });
}

export interface CreatePermanentVendorInput extends OperationsSessionContext {
  /** Exact path location used as the non-composable authority anchor. */
  readonly pathLocationId?: string;
  readonly name: string;
  readonly locationIds: readonly string[];
  readonly idempotencyKey: string;
}

export interface PermanentVendorResult {
  readonly id: string;
  readonly version: number;
  readonly name: string;
  readonly locationBindings: readonly { readonly locationId: string }[];
}

export interface GetPermanentVendorInput extends OperationsSessionContext {
  readonly pathLocationId: string;
  readonly vendorId: string;
}

export interface ListPermanentVendorsInput extends OperationsSessionContext {
  readonly pathLocationId: string;
  readonly limit?: number;
  readonly afterVendorId?: string;
}

export interface PermanentVendorPage {
  readonly items: readonly PermanentVendorResult[];
  readonly nextVendorId: string | null;
}

export function createPermanentVendor(
  pool: DatabasePool,
  input: CreatePermanentVendorInput
): Promise<PermanentVendorResult> {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  const name = normalizePermanentVendorName(input.name);
  if (input.locationIds.length === 0) throw new TypeError("locationIds must not be empty.");
  for (const locationId of input.locationIds) assertUuid(locationId, "locationId");
  const locationIds = [...new Set(input.locationIds)].sort();
  if (locationIds.length !== input.locationIds.length) {
    throw new TypeError("locationIds must be unique.");
  }
  assertPayoutIdempotencyKey(input.idempotencyKey);
  const pathLocationId = input.pathLocationId ?? locationIds[0];
  if (pathLocationId === undefined || !locationIds.includes(pathLocationId)) {
    throw new TypeError("pathLocationId must occur in locationIds.");
  }
  assertUuid(pathLocationId, "pathLocationId");
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.create_permanent_vendor($1,$2,$3,$4,$5::uuid[],$6,$7) AS result",
    [input.sessionId, input.supportGrantId ?? null, pathLocationId,
      name.displayName, locationIds, name.normalizedName, input.idempotencyKey]
  ));
}

export function getPermanentVendor(
  pool: DatabasePool,
  input: GetPermanentVendorInput
): Promise<PermanentVendorResult | null> {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  assertUuid(input.pathLocationId, "pathLocationId");
  assertUuid(input.vendorId, "vendorId");
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: PermanentVendorResult | null }>(
      "SELECT bm.get_permanent_vendor($1,$2,$3,$4) AS result",
      [input.sessionId, input.supportGrantId ?? null, input.pathLocationId, input.vendorId]
    );
    return result.rows[0]?.result ?? null;
  });
}

export function listPermanentVendors(
  pool: DatabasePool,
  input: ListPermanentVendorsInput
): Promise<PermanentVendorPage> {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  assertUuid(input.pathLocationId, "pathLocationId");
  if (input.afterVendorId !== undefined) assertUuid(input.afterVendorId, "afterVendorId");
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError("limit must be an integer from 1 through 100.");
  }
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.list_permanent_vendors($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.pathLocationId,
      input.afterVendorId ?? null, limit]
  ));
}
