import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";
import { OperationsConflictError } from "./operations.js";

export interface PayrollSessionContext {
  readonly sessionId: string;
  readonly supportGrantId?: string;
}

export interface PayrollExactMoney {
  readonly currency: string;
  readonly minorUnits: string;
}

export interface PayrollMutationReceipt {
  readonly id: string;
  readonly version: number;
  readonly status: "accepted";
  readonly request_id: string;
}

export interface AdvanceProjection {
  readonly id: string;
  readonly tenant_id: string;
  readonly location_id: string;
  readonly employee_location_id: string;
  readonly subject_membership_id: string;
  readonly source: "employee_request" | "manager_recorded";
  readonly state: "requested" | "approved" | "rejected" | "cancelled";
  readonly version: number;
  readonly amount: { readonly currency: string; readonly minor_units: string };
  readonly requested_amount: { readonly currency: string; readonly minor_units: string };
  readonly approved_amount: { readonly currency: string; readonly minor_units: string } | null;
  readonly disbursed_amount: { readonly currency: string; readonly minor_units: string };
  readonly net_repaid_amount: { readonly currency: string; readonly minor_units: string };
  readonly outstanding_amount: { readonly currency: string; readonly minor_units: string };
  readonly undisbursed_amount: { readonly currency: string; readonly minor_units: string };
  readonly payment_event_id: string | null;
  readonly payment_event_ids: readonly string[];
  readonly payment_status: "unpaid" | "partly_recorded" | "recorded";
  readonly requested_date: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly requested_by: string;
  readonly notes?: string | null;
}

export interface AdvancePage {
  readonly items: readonly AdvanceProjection[];
  readonly next_cursor: string | null;
}

export interface RequestOwnAdvanceInput extends PayrollSessionContext {
  readonly employeeLocationId: string;
  readonly amount: PayrollExactMoney;
  readonly requestedDate: string;
  readonly notes?: string;
  readonly idempotencyKey: string;
}

export interface DecideAdvanceInput extends PayrollSessionContext {
  readonly advanceId: string;
  readonly expectedVersion: number;
  readonly decision: "approve" | "reject";
  readonly reason?: string;
  readonly idempotencyKey: string;
}

export interface CreateManagerAdvanceInput extends PayrollSessionContext {
  readonly locationId: string;
  readonly employeeLocationId: string;
  readonly amount: PayrollExactMoney;
  readonly notes?: string;
  readonly idempotencyKey: string;
}

export interface CancelOwnAdvanceInput extends PayrollSessionContext {
  readonly advanceId: string;
  readonly expectedVersion: number;
  readonly reason?: string;
  readonly idempotencyKey: string;
}

export interface AllocateRecordedPaymentInput extends PayrollSessionContext {
  readonly locationId: string;
  readonly employeeLocationId: string;
  readonly paymentEventId: string;
  readonly expectedPaymentVersion: number;
  readonly amount: PayrollExactMoney;
  readonly payPeriodId?: string;
  readonly advanceId?: string;
  readonly idempotencyKey: string;
}

export interface RecordAdvanceRepaymentInput extends PayrollSessionContext {
  readonly advanceId: string;
  readonly amount: PayrollExactMoney;
  readonly actualRepaymentAt: string;
  readonly idempotencyKey: string;
}

export interface ReverseAdvanceRepaymentInput extends PayrollSessionContext {
  readonly repaymentId: string;
  readonly reason: string;
  readonly idempotencyKey: string;
}

export interface AdvanceRepaymentProjection {
  readonly id: string;
  readonly advance_id: string;
  readonly amount: { readonly currency: string; readonly minor_units: string };
  readonly actual_repayment_at: string;
  readonly recorded_at: string;
  readonly recorded_by: string;
  readonly reversed_at: string | null;
  readonly reversed_by: string | null;
}

export interface RepaymentHistoryPage {
  readonly items: readonly AdvanceRepaymentProjection[];
  readonly next_cursor: string | null;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const datePattern = /^\d{4}-\d{2}-\d{2}$/u;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(Z|([+-])(\d{2}):(\d{2}))$/u;
const maximumMoneyMinorUnits = 9_223_372_036_854_775_807n;

function assertUuid(value: string, field: string): void {
  if (!uuidPattern.test(value)) throw new TypeError(`${field} must be a UUID.`);
}

function assertDate(value: string, field: string): void {
  if (!datePattern.test(value)) throw new TypeError(`${field} must be YYYY-MM-DD.`);
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (parsed.toISOString().slice(0, 10) !== value) throw new TypeError(`${field} is invalid.`);
}

function assertInstant(value: string, field: string): void {
  const match = instantPattern.exec(value);
  if (match === null || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`${field} must be an RFC 3339 instant with an explicit offset.`);
  }
}

function assertContext(input: PayrollSessionContext): void {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
}

function assertMoney(value: PayrollExactMoney): void {
  if (!/^[A-Z]{3}$/u.test(value.currency)) throw new TypeError("amount.currency must be a three-letter uppercase code.");
  if (!/^[1-9][0-9]{0,18}$/u.test(value.minorUnits)) {
    throw new TypeError("amount.minorUnits must be positive decimal integer text.");
  }
  if (BigInt(value.minorUnits) > maximumMoneyMinorUnits) {
    throw new RangeError("amount.minorUnits exceeds the exact storage bound.");
  }
}

function assertIdempotencyKey(value: string): void {
  if (value.trim().length === 0 || value.length > 200) {
    throw new TypeError("idempotencyKey must contain 1 to 200 characters.");
  }
}

function assertPositiveVersion(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${field} must be a positive integer.`);
}

async function selectJson<T>(client: TenantClient, statement: string, parameters: readonly unknown[]): Promise<T> {
  try {
    const result = await client.query<{ result: T }>(statement, [...parameters]);
    const value = result.rows[0]?.result;
    if (value === undefined) throw new Error("Payroll database capability returned no result.");
    return value;
  } catch (error) {
    throw classifyPayrollError(error) ?? error;
  }
}

export function classifyPayrollError(error: unknown): OperationsConflictError | undefined {
  if (error === null || typeof error !== "object" || !("code" in error) ||
      !("constraint" in error) || error.code !== "BM409") return undefined;
  if ([
    "payroll_advance_state_conflict",
    "payroll_payment_allocation_conflict",
    "payroll_repayment_overage",
    "payroll_repayment_reversal_conflict"
  ].includes(String(error.constraint))) {
    return new OperationsConflictError("STATE_CONFLICT");
  }
  if (error.constraint === "operations_idempotency_conflict") {
    return new OperationsConflictError("IDEMPOTENCY_CONFLICT");
  }
  return undefined;
}

export function requestOwnAdvance(pool: DatabasePool, input: RequestOwnAdvanceInput): Promise<AdvanceProjection> {
  assertContext(input);
  assertUuid(input.employeeLocationId, "employeeLocationId");
  assertMoney(input.amount);
  assertDate(input.requestedDate, "requestedDate");
  assertIdempotencyKey(input.idempotencyKey);
  if (input.notes !== undefined && (typeof input.notes !== "string" || input.notes.length > 4000)) throw new TypeError("Advance notes must use at most 4,000 characters.");
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.request_own_advance($1,$2,$3,$4,$5::date,$6,$7) AS result",
    [input.sessionId, input.employeeLocationId, input.amount.minorUnits,
      input.amount.currency, input.requestedDate, input.idempotencyKey, input.notes ?? null]
  ));
}

export function listOwnAdvances(
  pool: DatabasePool,
  input: PayrollSessionContext & { readonly afterAdvanceId?: string; readonly limit?: number }
): Promise<AdvancePage> {
  assertContext(input);
  if (input.afterAdvanceId !== undefined) assertUuid(input.afterAdvanceId, "afterAdvanceId");
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be 1 through 100.");
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.list_own_advances($1,$2,$3) AS result",
    [input.sessionId, input.afterAdvanceId ?? null, limit]
  ));
}

export function decideEmployeeAdvance(pool: DatabasePool, input: DecideAdvanceInput): Promise<AdvanceProjection> {
  assertContext(input);
  assertUuid(input.advanceId, "advanceId");
  assertPositiveVersion(input.expectedVersion, "expectedVersion");
  assertIdempotencyKey(input.idempotencyKey);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.decide_employee_advance($1,$2,$3,$4,$5,$6,$7) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.advanceId, input.expectedVersion,
      input.decision, input.reason ?? "", input.idempotencyKey]
  ));
}

export function createManagerAdvance(pool: DatabasePool, input: CreateManagerAdvanceInput): Promise<AdvanceProjection> {
  assertContext(input);
  assertUuid(input.locationId, "locationId");
  assertUuid(input.employeeLocationId, "employeeLocationId");
  assertMoney(input.amount);
  assertIdempotencyKey(input.idempotencyKey);
  if (input.notes !== undefined && (typeof input.notes !== "string" || input.notes.length > 4000)) throw new TypeError("Advance notes must use at most 4,000 characters.");
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.create_manager_advance($1,$2,$3,$4,$5,$6,$7,$8) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.employeeLocationId,
      input.amount.minorUnits, input.amount.currency, input.idempotencyKey, input.notes ?? null]
  ));
}

export function listAuthorizedAdvances(
  pool: DatabasePool,
  input: PayrollSessionContext & { readonly afterAdvanceId?: string; readonly limit?: number }
): Promise<AdvancePage> {
  assertContext(input);
  if (input.afterAdvanceId !== undefined) assertUuid(input.afterAdvanceId, "afterAdvanceId");
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be 1 through 100.");
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.list_authorized_advances($1,$2,$3,$4) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.afterAdvanceId ?? null, limit]
  ));
}

export function getAuthorizedAdvance(
  pool: DatabasePool,
  input: PayrollSessionContext & { readonly advanceId: string }
): Promise<AdvanceProjection | null> {
  assertContext(input);
  assertUuid(input.advanceId, "advanceId");
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: AdvanceProjection | null }>(
      "SELECT bm.get_authorized_advance($1,$2,$3) AS result",
      [input.sessionId, input.supportGrantId ?? null, input.advanceId]
    );
    return result.rows[0]?.result ?? null;
  });
}

export function cancelOwnAdvance(pool: DatabasePool, input: CancelOwnAdvanceInput): Promise<AdvanceProjection> {
  assertContext(input);
  assertUuid(input.advanceId, "advanceId");
  assertPositiveVersion(input.expectedVersion, "expectedVersion");
  assertIdempotencyKey(input.idempotencyKey);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.cancel_own_advance($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.advanceId, input.expectedVersion, input.reason ?? "", input.idempotencyKey]
  ));
}

export function allocateRecordedPayment(pool: DatabasePool, input: AllocateRecordedPaymentInput): Promise<PayrollMutationReceipt> {
  assertContext(input);
  assertUuid(input.locationId, "locationId");
  assertUuid(input.employeeLocationId, "employeeLocationId");
  assertUuid(input.paymentEventId, "paymentEventId");
  assertPositiveVersion(input.expectedPaymentVersion, "expectedPaymentVersion");
  assertMoney(input.amount);
  if (input.payPeriodId !== undefined) assertUuid(input.payPeriodId, "payPeriodId");
  if (input.advanceId !== undefined) assertUuid(input.advanceId, "advanceId");
  if ((input.payPeriodId === undefined) === (input.advanceId === undefined)) {
    throw new TypeError("Exactly one of payPeriodId or advanceId is required.");
  }
  assertIdempotencyKey(input.idempotencyKey);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    `SELECT bm.allocate_recorded_payment(
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.employeeLocationId,
      input.paymentEventId, input.expectedPaymentVersion, input.amount.minorUnits,
      input.amount.currency, input.payPeriodId ?? null, input.advanceId ?? null,
      input.idempotencyKey]
  ));
}

export function recordAdvanceRepayment(pool: DatabasePool, input: RecordAdvanceRepaymentInput): Promise<PayrollMutationReceipt> {
  assertContext(input);
  assertUuid(input.advanceId, "advanceId");
  assertMoney(input.amount);
  assertInstant(input.actualRepaymentAt, "actualRepaymentAt");
  assertIdempotencyKey(input.idempotencyKey);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.record_advance_repayment($1,$2,$3,$4,$5,$6::timestamptz,$7) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.advanceId, input.amount.minorUnits,
      input.amount.currency, input.actualRepaymentAt, input.idempotencyKey]
  ));
}

export function reverseAdvanceRepayment(pool: DatabasePool, input: ReverseAdvanceRepaymentInput): Promise<PayrollMutationReceipt> {
  assertContext(input);
  assertUuid(input.repaymentId, "repaymentId");
  if (input.reason.trim().length === 0 || input.reason.length > 4000) {
    throw new TypeError("reason must contain 1 to 4000 characters.");
  }
  assertIdempotencyKey(input.idempotencyKey);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.reverse_advance_repayment($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.repaymentId,
      input.reason.trim(), input.idempotencyKey]
  ));
}

export function listAdvanceRepaymentHistory(
  pool: DatabasePool,
  input: PayrollSessionContext & { readonly advanceId: string; readonly afterRepaymentId?: string; readonly limit?: number }
): Promise<RepaymentHistoryPage | null> {
  assertContext(input);
  assertUuid(input.advanceId, "advanceId");
  if (input.afterRepaymentId !== undefined) assertUuid(input.afterRepaymentId, "afterRepaymentId");
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be 1 through 100.");
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: RepaymentHistoryPage | null }>(
      "SELECT bm.list_advance_repayment_history($1,$2,$3,$4,$5) AS result",
      [input.sessionId, input.supportGrantId ?? null, input.advanceId,
        input.afterRepaymentId ?? null, limit]
    );
    return result.rows[0]?.result ?? null;
  });
}
