import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";
import { classifyOperationsConflict, OperationsConflictError } from "./operations.js";

export interface PosReport {
  readonly id: string;
  readonly version: number;
  readonly business_date: string;
  readonly evidence_id: string;
  readonly evidence_version: number;
  readonly submitted_by: string;
  readonly submitted_at: string;
  readonly shift_assignment_id: string | null;
  readonly receipt: "received" | "replaced" | "rejected";
  readonly review: "not_reviewed" | "acknowledged" | "needs_followup";
  readonly supersedes_id: string | null;
  // Present on exact GET; receipt mutations/idempotent replay retain their shape.
  readonly saved_sales?:
    | { readonly state: "unavailable" | "not_recorded" }
    | { readonly state: "recorded"; readonly id: string; readonly version: number; readonly void_total: Money | null };
}

export interface SalesMutationReceipt {
  readonly id: string;
  readonly version: number;
  readonly status: "active" | "cancelled" | "accepted";
  readonly request_id: string;
}

export interface Money {
  readonly currency: string;
  readonly minor_units: string;
}

export interface SubmitPosReportInput {
  readonly sessionId: string;
  readonly supportGrantId?: string;
  readonly locationId: string;
  readonly business_date: string;
  readonly shift_assignment_id: string | null;
  readonly evidence_id: string;
  readonly evidence_version: number;
  readonly replaces_report_id?: string | null;
  readonly override_note?: string;
  readonly expected_replaced_version?: number;
  readonly idempotencyKey: string;
}

export interface GetPosReportInput {
  readonly sessionId: string;
  readonly supportGrantId?: string;
  readonly locationId: string;
  readonly reportId: string;
}

export interface SalesCategoryInput {
  readonly category_id: string;
  readonly amount: Money;
}

export interface RecordEvidencedSalesInput {
  readonly sessionId: string;
  readonly supportGrantId?: string;
  readonly locationId: string;
  readonly business_date: string;
  readonly report_id: string;
  readonly report_version: number;
  readonly gross_sales: Money;
  readonly void_total: Money | null;
  readonly categories: readonly SalesCategoryInput[];
  readonly evidence_id: string;
  readonly idempotencyKey: string;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const moneyPattern = /^(0|[1-9][0-9]{0,18})$/u;
const maxMoneyMinorUnits = 9_223_372_036_854_775_807n;

function assertUuid(value: string, field: string): void {
  if (!uuidPattern.test(value)) throw new TypeError(`${field} must be a UUID.`);
}

function assertVersion(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${field} must be a positive integer.`);
}

function assertDate(value: string, field: string): void {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (match === null) throw new TypeError(`${field} must use YYYY-MM-DD.`);
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (date.toISOString().slice(0, 10) !== value) throw new TypeError(`${field} is invalid.`);
}

function assertMoney(value: Money, field: string): void {
  if (!/^[A-Z]{3}$/u.test(value.currency)) throw new TypeError(`${field}.currency is invalid.`);
  if (!moneyPattern.test(value.minor_units)) throw new TypeError(`${field}.minor_units is invalid.`);
  if (BigInt(value.minor_units) > maxMoneyMinorUnits) {
    throw new TypeError(`${field}.minor_units exceeds the canonical money bound.`);
  }
}

function assertCommandKey(value: string): void {
  if (value.trim().length === 0 || value.length > 200) {
    throw new TypeError("idempotencyKey must contain 1 to 200 characters.");
  }
}

function assertSession(input: { sessionId: string; supportGrantId?: string; locationId: string }): void {
  assertUuid(input.sessionId, "sessionId");
  if (input.supportGrantId !== undefined) assertUuid(input.supportGrantId, "supportGrantId");
  assertUuid(input.locationId, "locationId");
}

function assertSubmit(input: SubmitPosReportInput): void {
  assertSession(input);
  assertDate(input.business_date, "business_date");
  if (input.shift_assignment_id !== null) assertUuid(input.shift_assignment_id, "shift_assignment_id");
  assertUuid(input.evidence_id, "evidence_id");
  assertVersion(input.evidence_version, "evidence_version");
  const replaces = input.replaces_report_id ?? null;
  if (replaces !== null) {
    assertUuid(replaces, "replaces_report_id");
    assertVersion(input.expected_replaced_version ?? 0, "expected_replaced_version");
  } else if (input.expected_replaced_version !== undefined) {
    throw new TypeError("expected_replaced_version requires replaces_report_id.");
  }
  if (input.override_note !== undefined && input.override_note.length > 4000) {
    throw new TypeError("override_note exceeds 4000 characters.");
  }
  assertCommandKey(input.idempotencyKey);
}

function assertSales(input: RecordEvidencedSalesInput): void {
  assertSession(input);
  assertDate(input.business_date, "business_date");
  assertUuid(input.report_id, "report_id");
  assertVersion(input.report_version, "report_version");
  assertMoney(input.gross_sales, "gross_sales");
  if (input.void_total !== null) {
    assertMoney(input.void_total, "void_total");
    if (input.void_total.currency !== input.gross_sales.currency) {
      throw new TypeError("void_total.currency must match gross_sales.currency.");
    }
  }
  for (const category of input.categories) {
    assertUuid(category.category_id, "categories.category_id");
    assertMoney(category.amount, "categories.amount");
    if (category.amount.currency !== input.gross_sales.currency) {
      throw new TypeError("category amount currency must match gross_sales.currency.");
    }
  }
  if (new Set(input.categories.map((category) => category.category_id)).size !== input.categories.length) {
    throw new TypeError("categories.category_id values must be unique.");
  }
  assertUuid(input.evidence_id, "evidence_id");
  assertCommandKey(input.idempotencyKey);
}

async function selectJson<T>(
  client: TenantClient,
  statement: string,
  parameters: readonly unknown[]
): Promise<T> {
  try {
    const result = await client.query<{ result: T }>(statement, [...parameters]);
    const value = result.rows[0]?.result;
    if (value === undefined) throw new Error("POS database capability returned no result.");
    return value;
  } catch (error) {
    throw classifyPosConflict(error) ?? error;
  }
}

export function classifyPosConflict(error: unknown): OperationsConflictError | undefined {
  if (error !== null && typeof error === "object" && "code" in error &&
      "constraint" in error && error.code === "BM409" &&
      error.constraint === "evidenced_sales_source_state_conflict") {
    return new OperationsConflictError("STATE_CONFLICT");
  }
  return classifyOperationsConflict(error);
}

export function submitPosReport(pool: DatabasePool, input: SubmitPosReportInput): Promise<PosReport> {
  assertSubmit(input);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.submit_pos_report($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.business_date,
      input.shift_assignment_id, input.evidence_id, input.evidence_version,
      input.replaces_report_id ?? null, input.override_note ?? null,
      input.expected_replaced_version ?? null, input.idempotencyKey]
  ));
}

export function getPosReport(pool: DatabasePool, input: GetPosReportInput): Promise<PosReport | null> {
  assertSession(input);
  assertUuid(input.reportId, "reportId");
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: PosReport | null }>(
      "SELECT bm.get_pos_report($1,$2,$3,$4) AS result",
      [input.sessionId, input.supportGrantId ?? null, input.locationId, input.reportId]
    );
    return result.rows[0]?.result ?? null;
  });
}

export function recordEvidencedSales(
  pool: DatabasePool,
  input: RecordEvidencedSalesInput
): Promise<SalesMutationReceipt> {
  assertSales(input);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    `SELECT bm.record_evidenced_sales(
       $1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13
     ) AS result`,
    [input.sessionId, input.supportGrantId ?? null, input.locationId, input.business_date,
      input.report_id, input.report_version, input.gross_sales.currency,
      input.gross_sales.minor_units, input.void_total?.currency ?? null,
      input.void_total?.minor_units ?? null, JSON.stringify(input.categories),
      input.evidence_id, input.idempotencyKey]
  ));
}

export interface PosReportVersion {
  readonly id: string;
  readonly version: number;
  readonly is_current: boolean;
  readonly submitted_at: string;
  readonly submitted_by: { readonly id: string; readonly name: string };
  readonly replaces_version: number | null;
  readonly review: string;
  readonly sales_recorded: boolean;
}

/** Every version of the POS report for a business date, newest first, with who submitted each. */
export function listPosReportVersions(
  pool: DatabasePool,
  input: { readonly sessionId: string; readonly locationId: string; readonly businessDate: string }
): Promise<readonly PosReportVersion[] | null> {
  assertUuid(input.sessionId, "sessionId");
  assertUuid(input.locationId, "locationId");
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: PosReportVersion[] | null }>(
      "SELECT bm.list_pos_report_versions($1,$2,$3::date) AS result",
      [input.sessionId, input.locationId, input.businessDate]);
    return result.rows[0]?.result ?? null;
  });
}
