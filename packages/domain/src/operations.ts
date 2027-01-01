export const safeDropCategoryValues = ["PNC Safe", "Reg Safe", "Liquid Cash"] as const;
export const payoutPurposeValues = ["Vendor", "Payroll", "Owner Expense"] as const;
/** A category the store added itself (owner, 31 Dec 2026, migration 293): "cat:" and its id, never its name. */
export type AddedCategory = `cat:${string}`;
export const isAddedCategory = (value: unknown): value is AddedCategory => typeof value === "string" && /^cat:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
export const isSafeDropCategory = (value: unknown): value is SafeDropCategoryValue => (safeDropCategoryValues as readonly unknown[]).includes(value) || isAddedCategory(value);
export const isPayoutPurpose = (value: unknown): value is PayoutPurposeValue => (payoutPurposeValues as readonly unknown[]).includes(value) || isAddedCategory(value);

export interface PermanentVendorNameIdentity {
  /** Approved human-facing value. Internal Unicode whitespace is preserved. */
  readonly displayName: string;
  /** Server-owned identity. Never include this value in a public projection. */
  readonly normalizedName: string;
}

/**
 * Canonical D-29 permanent-vendor identity boundary.
 * Keep this as JavaScript: PostgreSQL normalization/case folding is not equivalent.
 */
export function normalizePermanentVendorName(name: string): PermanentVendorNameIdentity {
  const displayName = name.trim();
  const normalizedName = name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
  if (displayName.length === 0 || normalizedName.length === 0) {
    throw new TypeError("name must not be empty after normalization.");
  }
  if (displayName.length > 200 || normalizedName.length > 200) {
    throw new TypeError("name must contain at most 200 characters.");
  }
  return { displayName, normalizedName };
}

export type SafeDropCategoryValue = typeof safeDropCategoryValues[number] | AddedCategory;
export type PayoutPurposeValue = typeof payoutPurposeValues[number] | AddedCategory;

export interface SafeDropCreateCommand {
  readonly occurredAt: string;
  readonly shiftAssignmentId: string | null;
  readonly notes?: string;
  readonly evidenceIds?: readonly string[];
  readonly category: SafeDropCategoryValue;
  readonly amount: {
    readonly currency: string;
    /** Exact decimal integer text. Never convert this value to a JavaScript number. */
    readonly minorUnits: string;
  };
  readonly pncMachineId: string | null;
}

export interface SafeDropExpectedCurrentCommand {
  readonly expectedVersion?: number;
  readonly expectedRevisionId?: string;
}

export interface SafeDropCorrectionCommand extends SafeDropExpectedCurrentCommand {
  readonly occurredAt: string;
  readonly notes?: string;
  readonly evidenceIds?: readonly string[];
  readonly category: SafeDropCategoryValue;
  readonly amount: { readonly currency: string; readonly minorUnits: string };
  readonly pncMachineId: string | null;
  /** The PNC day the person chose for PNC Safe money (migration 274). */
  readonly pncDay?: string;
}

export interface SafeDropCancellationCommand extends SafeDropExpectedCurrentCommand {
  readonly cancellationReason: string;
}

export interface SafeDropSourceProjection {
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
  readonly category: SafeDropCategoryValue;
  readonly amount: { readonly currency: string; readonly minorUnits: string };
  readonly pncMachineId: string | null;
  readonly pncDay?: string | null;
  readonly pncDayChosen?: boolean;
  readonly revisionId?: string;
  readonly revisionNumber?: number;
  readonly correctionDeadlineAt?: string;
  readonly isActiveForOperationalTotals?: boolean;
  readonly cancellation?: { readonly cancelledAt: string; readonly cancelledBy: string; readonly reason: string };
  readonly capabilities?: { readonly canCorrect: boolean; readonly canCancel: boolean };
}

export interface SafeDropTotalsSourceProjection {
  readonly businessDate: string;
  readonly asOf: string;
  readonly snapshotId: string;
  readonly pncSafe: { readonly currency: string; readonly minorUnits: string };
  readonly regSafe: { readonly currency: string; readonly minorUnits: string };
  readonly liquidCash: { readonly currency: string; readonly minorUnits: string };
  readonly total: { readonly currency: string; readonly minorUnits: string };
}

export interface PublicSafeDrop {
  readonly id: string;
  readonly tenant_id: string;
  readonly location_id: string;
  readonly version: number;
  readonly original_author_id: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly occurred_at: string;
  readonly business_date: string;
  readonly shift_assignment_id: string | null;
  readonly editable_until: string;
  readonly source_kind: "manual" | "validated_import";
  readonly status: "active" | "cancelled";
  readonly economic_event_id: string | null;
  readonly notes: string;
  readonly evidence_ids: readonly string[];
  readonly category: SafeDropCategoryValue;
  readonly amount: { readonly currency: string; readonly minor_units: string };
  readonly pnc_machine_id: string | null;
  /** PNC Safe only: the PNC report day the drop counts on, and whether a person chose it. */
  readonly pnc_day?: string | null;
  readonly pnc_day_chosen?: boolean;
  readonly revision_id?: string;
  readonly revision_number?: number;
  readonly correction_deadline_at?: string;
  readonly is_active_for_operational_totals?: boolean;
  readonly cancellation?: { readonly cancelled_at: string; readonly cancelled_by: string; readonly reason: string };
  readonly capabilities?: { readonly can_correct: boolean; readonly can_cancel: boolean };
}

export interface SafeDropRevisionSource {
  readonly revision_id: string;
  readonly revision_number: number;
  readonly version: number;
  readonly committed_at: string;
  readonly transition: "created" | "corrected" | "cancelled";
  readonly actor: { readonly id: string; readonly kind: "user" | "support" | "service" };
  readonly safe_drop: SafeDropSourceProjection;
}

export interface SafeDropMutationResultSource {
  readonly safeDrop: SafeDropSourceProjection;
  readonly revision: SafeDropRevisionSource;
}

export interface PublicSafeDropTotals {
  readonly business_date: string;
  readonly as_of: string;
  readonly snapshot_id: string;
  readonly pnc_safe: { readonly currency: string; readonly minor_units: string };
  readonly reg_safe: { readonly currency: string; readonly minor_units: string };
  readonly liquid_cash: { readonly currency: string; readonly minor_units: string };
  readonly total: { readonly currency: string; readonly minor_units: string };
}

export interface PublicSafeDropPage {
  readonly items: readonly PublicSafeDrop[];
  readonly next_cursor: string | null;
  readonly safe_drop_totals: PublicSafeDropTotals;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const BUSINESS_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const RFC3339_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):([0-5]\d))$/u;

function strictObject(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  return Object.keys(object).every((key) => keys.includes(key)) ? object : null;
}

function uuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function isSafeDropBusinessDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = BUSINESS_DATE.exec(value);
  if (match === null) return false;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  if (year < 1) return false;
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  parsed.setUTCHours(0, 0, 0, 0);
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day;
}

const FUTURE_TOLERANCE_MS = 15 * 60 * 1000;
/** Occurrence times may not be more than 15 minutes in the future (clock-skew tolerance). */
export function isNotFutureInstant(value: string, now: number = Date.now()): boolean {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed <= now + FUTURE_TOLERANCE_MS;
}

export function isSafeDropInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = RFC3339_INSTANT.exec(value);
  if (match === null) return false;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const offsetHours = match[8] === "Z" ? 0 : Number(match[10]);
  const offsetMinutes = match[8] === "Z" ? 0 : Number(match[11]);
  if (year < 1 || offsetHours > 14 || (offsetHours === 14 && offsetMinutes !== 0)) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day && Number.isFinite(Date.parse(value));
}

function parsePositiveMoney(value: unknown): SafeDropCreateCommand["amount"] | null {
  const amount = strictObject(value, ["currency", "minor_units"]);
  if (amount === null || Object.keys(amount).length !== 2 || typeof amount.currency !== "string" ||
      !/^[A-Z]{3}$/u.test(amount.currency) || typeof amount.minor_units !== "string" ||
      !/^[1-9][0-9]{0,18}$/u.test(amount.minor_units)) return null;
  return { currency: amount.currency, minorUnits: amount.minor_units };
}

export function parseSafeDropCreate(value: unknown): SafeDropCreateCommand | null {
  const body = strictObject(value, [
    "occurred_at", "shift_assignment_id", "notes", "evidence_ids", "category", "amount",
    "pnc_machine_id"
  ]);
  if (body === null || !isSafeDropInstant(body.occurred_at) || !isNotFutureInstant(body.occurred_at) ||
      (body.shift_assignment_id !== null && !uuid(body.shift_assignment_id)) ||
      (body.notes !== undefined && (typeof body.notes !== "string" || body.notes.length > 4000)) ||
      !isSafeDropCategory(body.category) ||
      (body.pnc_machine_id !== undefined && body.pnc_machine_id !== null && !uuid(body.pnc_machine_id))) return null;
  if (!Object.hasOwn(body, "shift_assignment_id")) return null;
  const amount = parsePositiveMoney(body.amount);
  if (amount === null) return null;
  let evidenceIds: readonly string[] | undefined;
  if (body.evidence_ids !== undefined) {
    if (!Array.isArray(body.evidence_ids) || body.evidence_ids.length > 20 ||
        body.evidence_ids.some((evidenceId) => !uuid(evidenceId)) ||
        new Set(body.evidence_ids).size !== body.evidence_ids.length) return null;
    evidenceIds = body.evidence_ids as string[];
  }
  const category = body.category as SafeDropCategoryValue;
  const pncMachineId = (body.pnc_machine_id ?? null) as string | null;
  if (category !== "PNC Safe" && pncMachineId !== null) return null;
  return {
    occurredAt: body.occurred_at,
    shiftAssignmentId: body.shift_assignment_id as string | null,
    ...(body.notes === undefined ? {} : { notes: body.notes as string }),
    ...(evidenceIds === undefined ? {} : { evidenceIds }),
    category,
    amount,
    pncMachineId
  };
}

export function parseSafeDropCorrection(value: unknown): SafeDropCorrectionCommand | null {
  const body = strictObject(value, [
    "expected_version", "expected_revision_id", "occurred_at", "notes", "evidence_ids",
    "category", "amount", "pnc_machine_id", "pnc_day"
  ]);
  if (body === null) return null;
  // The PNC day the person chose (migration 274): only with PNC Safe; the server refuses a change to PNC without it.
  if (body.pnc_day !== undefined && body.pnc_day !== null &&
      (body.category !== "PNC Safe" || !isSafeDropBusinessDate(body.pnc_day))) return null;
  const expected = parseExpectedCurrent(body);
  if (expected === null) return null;
  const parsed = parseSafeDropCreate({
    occurred_at: body.occurred_at,
    shift_assignment_id: null,
    ...(body.notes === undefined ? {} : { notes: body.notes }),
    ...(body.evidence_ids === undefined ? {} : { evidence_ids: body.evidence_ids }),
    category: body.category,
    amount: body.amount,
    pnc_machine_id: body.pnc_machine_id
  });
  if (parsed === null) return null;
  return {
    ...expected,
    occurredAt: parsed.occurredAt,
    ...(parsed.notes === undefined ? {} : { notes: parsed.notes }),
    ...(parsed.evidenceIds === undefined ? {} : { evidenceIds: parsed.evidenceIds }),
    category: parsed.category,
    amount: parsed.amount,
    pncMachineId: parsed.pncMachineId,
    ...(typeof body.pnc_day === "string" ? { pncDay: body.pnc_day } : {})
  };
}

export function parseSafeDropCancellation(value: unknown): SafeDropCancellationCommand | null {
  const body = strictObject(value, ["expected_version", "expected_revision_id", "cancellation_reason"]);
  if (body === null || Object.keys(body).length !== 2) return null;
  const expected = parseExpectedCurrent(body);
  const reason = normalizedText(body.cancellation_reason, 4000);
  return expected === null || reason === null ? null : { ...expected, cancellationReason: reason };
}

function projectMoney(value: { readonly currency: string; readonly minorUnits: string }) {
  return { currency: value.currency, minor_units: value.minorUnits };
}

export function projectSafeDrop(value: SafeDropSourceProjection): PublicSafeDrop {
  return {
    id: value.id,
    tenant_id: value.tenantId,
    location_id: value.locationId,
    version: value.version,
    original_author_id: value.originalAuthorId,
    created_at: value.createdAt,
    updated_at: value.updatedAt,
    occurred_at: value.occurredAt,
    business_date: value.businessDate,
    shift_assignment_id: value.shiftAssignmentId,
    editable_until: value.editableUntil,
    source_kind: value.sourceKind,
    status: value.status,
    economic_event_id: value.economicEventId,
    notes: value.notes,
    evidence_ids: [...value.evidenceIds],
    category: value.category,
    amount: projectMoney(value.amount),
    pnc_machine_id: value.pncMachineId,
    ...(value.pncDay === undefined ? {} : { pnc_day: value.pncDay }),
    ...(value.pncDayChosen === undefined ? {} : { pnc_day_chosen: value.pncDayChosen }),
    ...(value.revisionId === undefined ? {} : { revision_id: value.revisionId }),
    ...(value.revisionNumber === undefined ? {} : { revision_number: value.revisionNumber }),
    ...(value.correctionDeadlineAt === undefined ? {} : {
      correction_deadline_at: value.correctionDeadlineAt
    }),
    ...(value.isActiveForOperationalTotals === undefined ? {} : {
      is_active_for_operational_totals: value.isActiveForOperationalTotals
    }),
    ...(value.cancellation === undefined ? {} : { cancellation: {
      cancelled_at: value.cancellation.cancelledAt,
      cancelled_by: value.cancellation.cancelledBy,
      reason: value.cancellation.reason
    } }),
    ...(value.capabilities === undefined ? {} : { capabilities: {
      can_correct: value.capabilities.canCorrect,
      can_cancel: value.capabilities.canCancel
    } })
  };
}

export function projectSafeDropRevision(value: SafeDropRevisionSource): Record<string, unknown> {
  if (!uuid(value.revision_id) || !Number.isSafeInteger(value.revision_number) ||
      value.revision_number < 1 || !Number.isSafeInteger(value.version) || value.version < 1 ||
      !isSafeDropInstant(value.committed_at) ||
      !["created", "corrected", "cancelled"].includes(value.transition) ||
      !uuid(value.actor.id) || !["user", "support", "service"].includes(value.actor.kind)) {
    throw new TypeError("Safe Drop revision projection is inconsistent.");
  }
  return {
    revision_id: value.revision_id,
    revision_number: value.revision_number,
    version: value.version,
    committed_at: value.committed_at,
    transition: value.transition,
    actor: { id: value.actor.id, kind: value.actor.kind },
    safe_drop: projectSafeDrop(value.safe_drop)
  };
}

export function projectSafeDropMutationResult(value: SafeDropMutationResultSource): Record<string, unknown> {
  return { safe_drop: projectSafeDrop(value.safeDrop), revision: projectSafeDropRevision(value.revision) };
}

export function projectSafeDropRevisionPage(items: readonly SafeDropRevisionSource[], nextCursor: string | null) {
  return { items: items.map(projectSafeDropRevision), next_cursor: nextCursor };
}

export function projectSafeDropTotals(value: SafeDropTotalsSourceProjection): PublicSafeDropTotals {
  return {
    business_date: value.businessDate,
    as_of: value.asOf,
    snapshot_id: value.snapshotId,
    pnc_safe: projectMoney(value.pncSafe),
    reg_safe: projectMoney(value.regSafe),
    liquid_cash: projectMoney(value.liquidCash),
    total: projectMoney(value.total)
  };
}

export function projectSafeDropPage(input: {
  readonly items: readonly SafeDropSourceProjection[];
  readonly totals: SafeDropTotalsSourceProjection;
  readonly nextCursor: string | null;
}): PublicSafeDropPage {
  return {
    items: input.items.map(projectSafeDrop),
    next_cursor: input.nextCursor,
    safe_drop_totals: projectSafeDropTotals(input.totals)
  };
}

export interface PayoutCreateCommand {
  readonly occurredAt: string;
  readonly shiftAssignmentId: string | null;
  readonly notes?: string;
  readonly evidenceIds?: readonly string[];
  readonly method: "Cash" | "Check";
  readonly purpose: PayoutPurposeValue;
  readonly amount: { readonly currency: string; readonly minorUnits: string };
  readonly vendor?: { readonly kind: "permanent"; readonly vendorId: string } |
    { readonly kind: "other"; readonly otherName: string };
  readonly invoiceNumber?: string;
  readonly checkNumber?: string;
  readonly paySubjectId?: string;
}

export interface PayoutExpectedCurrentCommand {
  readonly expectedVersion?: number;
  readonly expectedRevisionId?: string;
}

export interface PayoutCorrectionCommand extends PayoutExpectedCurrentCommand {
  readonly occurredAt: string;
  readonly notes?: string;
  readonly evidenceIds?: readonly string[];
  readonly method: "Cash" | "Check";
  readonly purpose: PayoutPurposeValue;
  readonly amount: { readonly currency: string; readonly minorUnits: string };
  readonly vendor?: { readonly kind: "permanent"; readonly vendorId: string } |
    { readonly kind: "other"; readonly otherName: string };
  readonly invoiceNumber?: string;
  readonly checkNumber?: string;
  readonly paySubjectId?: string;
}

export interface PayoutCancellationCommand extends PayoutExpectedCurrentCommand {
  readonly cancellationReason: string;
}

export interface PermanentVendorCreateCommand {
  readonly name: string;
  readonly locationIds: readonly string[];
}

export interface PayoutSourceCommon {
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
  readonly method: "Cash" | "Check";
}

export interface PayoutFullCancellationSummarySource {
  readonly cancelledAt: string;
  readonly cancelledBy: string;
  readonly reason: string;
}

export interface PayoutRedactedCancellationSummarySource {
  readonly cancelledAt: string;
  readonly cancelledBy: string;
}

export type PayoutSourceProjection =
  | (PayoutSourceCommon & {
      readonly projection: "authorized";
      readonly purpose: PayoutPurposeValue;
      readonly amount: { readonly currency: string; readonly minorUnits: string };
      readonly notes: string;
      readonly evidenceIds: readonly string[];
      readonly vendor?: { readonly vendorId: string } | { readonly otherName: string };
      readonly invoiceNumber?: string;
      readonly checkNumber?: string;
      readonly paySubjectId?: string;
      readonly cancellation?: PayoutFullCancellationSummarySource | null;
    })
  | (PayoutSourceCommon & {
      readonly projection: "creator_amount";
      readonly purpose: "Payroll";
      readonly amount: { readonly currency: string; readonly minorUnits: string };
      readonly cancellation?: PayoutRedactedCancellationSummarySource | null;
    })
  | {
      readonly projection: "restricted";
      readonly id: string;
      readonly version: number;
      readonly originalAuthorId: string;
      readonly businessDate: string;
      readonly status: "active" | "cancelled";
      readonly purpose: "Payroll";
    };

export interface PermanentVendorSourceProjection {
  readonly id: string;
  readonly version: number;
  readonly name: string;
  readonly locationBindings: readonly { readonly locationId: string }[];
}

export interface PayoutRevisionActorSource {
  readonly id: string;
  readonly kind: "user" | "support" | "service";
}

export interface PayoutRevisionSource {
  readonly revision_id: string;
  readonly revision_number: number;
  readonly version: number;
  readonly committed_at: string;
  readonly transition: "created" | "corrected" | "cancelled";
  readonly actor: PayoutRevisionActorSource;
  readonly payout: Exclude<PayoutSourceProjection, { readonly projection: "restricted" }>;
}

export interface PayoutMutationResultSource {
  readonly payout: PayoutSourceProjection;
  readonly revision: PayoutRevisionSource;
}

function normalizedText(value: unknown, maximum: number): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length >= 1 && normalized.length <= maximum ? normalized : null;
}

export function parsePayoutCreate(value: unknown): PayoutCreateCommand | null {
  const body = strictObject(value, [
    "occurred_at", "shift_assignment_id", "notes", "evidence_ids", "method", "purpose", "amount",
    "invoice_number", "check_number", "pay_subject_id", "vendor_id", "other_name"
  ]);
  if (body === null || !isSafeDropInstant(body.occurred_at) || !isNotFutureInstant(body.occurred_at) ||
      !Object.hasOwn(body, "shift_assignment_id") ||
      (body.shift_assignment_id !== null && !uuid(body.shift_assignment_id)) ||
      !["Cash", "Check"].includes(body.method as string) ||
      !isPayoutPurpose(body.purpose) ||
      (body.notes !== undefined && (typeof body.notes !== "string" || body.notes.length > 4000))) return null;
  const amount = parsePositiveMoney(body.amount);
  if (amount === null || (amount.minorUnits.length === 19 && amount.minorUnits > "9223372036854775807")) return null;
  let evidenceIds: readonly string[] | undefined;
  if (body.evidence_ids !== undefined) {
    if (!Array.isArray(body.evidence_ids) || body.evidence_ids.length > 20 ||
        body.evidence_ids.some((id) => !uuid(id)) || new Set(body.evidence_ids).size !== body.evidence_ids.length) {
      return null;
    }
    evidenceIds = body.evidence_ids as string[];
  }
  const invoiceText = body.invoice_number === undefined ? undefined : normalizedText(body.invoice_number, 120);
  const checkText = body.check_number === undefined ? undefined : normalizedText(body.check_number, 80);
  const otherText = body.other_name === undefined ? undefined : normalizedText(body.other_name, 200);
  if ((body.invoice_number !== undefined && invoiceText === null) ||
      (body.check_number !== undefined && checkText === null) ||
      (body.other_name !== undefined && otherText === null) ||
      (body.vendor_id !== undefined && !uuid(body.vendor_id)) ||
      (body.pay_subject_id !== undefined && !uuid(body.pay_subject_id))) return null;
  const invoiceNumber = invoiceText ?? undefined;
  const checkNumber = checkText ?? undefined;
  const otherName = otherText ?? undefined;
  const method = body.method as PayoutCreateCommand["method"];
  const purpose = body.purpose as PayoutCreateCommand["purpose"];
  if (method === "Cash" && body.check_number !== undefined) return null;
  if (purpose === "Vendor") {
    if (invoiceNumber === undefined || (body.vendor_id === undefined) === (otherName === undefined) ||
        body.pay_subject_id !== undefined) return null;
  } else if (purpose === "Payroll") {
    if (body.pay_subject_id === undefined || body.vendor_id !== undefined || otherName !== undefined ||
        body.invoice_number !== undefined) return null;
  } else if (body.vendor_id !== undefined || otherName !== undefined || body.invoice_number !== undefined ||
      body.pay_subject_id !== undefined) return null;
  const vendor = purpose !== "Vendor" ? undefined : body.vendor_id !== undefined
    ? { kind: "permanent" as const, vendorId: body.vendor_id as string }
    : { kind: "other" as const, otherName: otherName as string };
  return {
    occurredAt: body.occurred_at,
    shiftAssignmentId: body.shift_assignment_id as string | null,
    ...(body.notes === undefined ? {} : { notes: body.notes as string }),
    ...(evidenceIds === undefined ? {} : { evidenceIds }),
    method, purpose, amount,
    ...(vendor === undefined ? {} : { vendor }),
    ...(invoiceNumber === undefined ? {} : { invoiceNumber }),
    ...(checkNumber === undefined ? {} : { checkNumber }),
    ...(body.pay_subject_id === undefined ? {} : { paySubjectId: body.pay_subject_id as string })
  };
}

function parseExpectedCurrent(body: Record<string, unknown>): PayoutExpectedCurrentCommand | null {
  const hasVersion = Object.hasOwn(body, "expected_version");
  const hasRevision = Object.hasOwn(body, "expected_revision_id");
  if (hasVersion === hasRevision) return null;
  if (hasVersion) {
    return Number.isSafeInteger(body.expected_version) && Number(body.expected_version) >= 1
      ? { expectedVersion: body.expected_version as number } : null;
  }
  return uuid(body.expected_revision_id) ? { expectedRevisionId: body.expected_revision_id } : null;
}

function parsePayoutEconomicFields(body: Record<string, unknown>): Omit<PayoutCreateCommand, "shiftAssignmentId"> | null {
  if (!isSafeDropInstant(body.occurred_at) || !isNotFutureInstant(body.occurred_at) ||
      !["Cash", "Check"].includes(body.method as string) ||
      !isPayoutPurpose(body.purpose) ||
      (body.notes !== undefined && (typeof body.notes !== "string" || body.notes.length > 4000))) return null;
  const amount = parsePositiveMoney(body.amount);
  if (amount === null || (amount.minorUnits.length === 19 && amount.minorUnits > "9223372036854775807")) return null;
  let evidenceIds: readonly string[] | undefined;
  if (body.evidence_ids !== undefined) {
    if (!Array.isArray(body.evidence_ids) || body.evidence_ids.length > 20 ||
        body.evidence_ids.some((id) => !uuid(id)) || new Set(body.evidence_ids).size !== body.evidence_ids.length) {
      return null;
    }
    evidenceIds = body.evidence_ids as string[];
  }
  const invoiceText = body.invoice_number === undefined ? undefined : normalizedText(body.invoice_number, 120);
  const checkText = body.check_number === undefined ? undefined : normalizedText(body.check_number, 80);
  const otherText = body.other_name === undefined ? undefined : normalizedText(body.other_name, 200);
  if ((body.invoice_number !== undefined && invoiceText === null) ||
      (body.check_number !== undefined && checkText === null) ||
      (body.other_name !== undefined && otherText === null) ||
      (body.vendor_id !== undefined && !uuid(body.vendor_id)) ||
      (body.pay_subject_id !== undefined && !uuid(body.pay_subject_id))) return null;
  const invoiceNumber = invoiceText ?? undefined;
  const checkNumber = checkText ?? undefined;
  const otherName = otherText ?? undefined;
  const method = body.method as PayoutCreateCommand["method"];
  const purpose = body.purpose as PayoutCreateCommand["purpose"];
  if (method === "Cash" && body.check_number !== undefined) return null;
  if (purpose === "Vendor") {
    if (invoiceNumber === undefined || (body.vendor_id === undefined) === (otherName === undefined) ||
        body.pay_subject_id !== undefined) return null;
  } else if (purpose === "Payroll") {
    if (body.pay_subject_id === undefined || body.vendor_id !== undefined || otherName !== undefined ||
        body.invoice_number !== undefined) return null;
  } else if (body.vendor_id !== undefined || otherName !== undefined || body.invoice_number !== undefined ||
      body.pay_subject_id !== undefined) return null;
  const vendor = purpose !== "Vendor" ? undefined : body.vendor_id !== undefined
    ? { kind: "permanent" as const, vendorId: body.vendor_id as string }
    : { kind: "other" as const, otherName: otherName as string };
  return {
    occurredAt: body.occurred_at as string,
    ...(body.notes === undefined ? {} : { notes: body.notes as string }),
    ...(evidenceIds === undefined ? {} : { evidenceIds }),
    method, purpose, amount,
    ...(vendor === undefined ? {} : { vendor }),
    ...(invoiceNumber === undefined ? {} : { invoiceNumber }),
    ...(checkNumber === undefined ? {} : { checkNumber }),
    ...(body.pay_subject_id === undefined ? {} : { paySubjectId: body.pay_subject_id as string })
  };
}

export function parsePayoutCorrection(value: unknown): PayoutCorrectionCommand | null {
  const body = strictObject(value, [
    "occurred_at", "notes", "evidence_ids", "method", "purpose", "amount", "invoice_number",
    "check_number", "pay_subject_id", "expected_version", "vendor_id", "other_name", "expected_revision_id"
  ]);
  if (body === null) return null;
  const current = parseExpectedCurrent(body);
  const economic = parsePayoutEconomicFields(body);
  return current === null || economic === null ? null : { ...economic, ...current };
}

export function parsePayoutCancellation(value: unknown): PayoutCancellationCommand | null {
  const body = strictObject(value, ["expected_version", "expected_revision_id", "cancellation_reason"]);
  if (body === null) return null;
  const current = parseExpectedCurrent(body);
  const reason = normalizedText(body.cancellation_reason, 4000);
  return current === null || reason === null ? null : { cancellationReason: reason, ...current };
}

export function parsePermanentVendorCreate(value: unknown): PermanentVendorCreateCommand | null {
  const body = strictObject(value, ["name", "location_ids"]);
  const name = normalizedText(body?.name, 200);
  if (body === null || name === null || !Array.isArray(body.location_ids) || body.location_ids.length < 1 ||
      body.location_ids.some((id) => !uuid(id)) || new Set(body.location_ids).size !== body.location_ids.length) {
    return null;
  }
  return { name, locationIds: body.location_ids as string[] };
}

function validMoney(value: { readonly currency: string; readonly minorUnits: string }): boolean {
  return /^[A-Z]{3}$/u.test(value.currency) && /^[1-9][0-9]{0,18}$/u.test(value.minorUnits) &&
    (value.minorUnits.length < 19 || value.minorUnits <= "9223372036854775807");
}

function projectPayoutCommon(value: PayoutSourceCommon) {
  if (!uuid(value.id) || !uuid(value.tenantId) || !uuid(value.locationId) || !uuid(value.originalAuthorId) ||
      !Number.isSafeInteger(value.version) || value.version < 1 || !isSafeDropInstant(value.createdAt) ||
      !isSafeDropInstant(value.updatedAt) || !isSafeDropInstant(value.occurredAt) ||
      !isSafeDropBusinessDate(value.businessDate) ||
      (value.shiftAssignmentId !== null && !uuid(value.shiftAssignmentId)) ||
      !isSafeDropInstant(value.editableUntil) || !["manual", "validated_import"].includes(value.sourceKind) ||
      !["active", "cancelled"].includes(value.status) ||
      (value.economicEventId !== null && !uuid(value.economicEventId)) || !["Cash", "Check"].includes(value.method)) {
    throw new TypeError("Payout projection is inconsistent.");
  }
  const revisionFields = value.revisionId === undefined && value.revisionNumber === undefined &&
      value.correctionDeadlineAt === undefined && value.isActiveForOperationalTotals === undefined ? {} : (() => {
        if (!uuid(value.revisionId) || !Number.isSafeInteger(value.revisionNumber) || Number(value.revisionNumber) < 1 ||
            !isSafeDropInstant(value.correctionDeadlineAt) ||
            typeof value.isActiveForOperationalTotals !== "boolean") {
          throw new TypeError("Payout revision projection is inconsistent.");
        }
        return {
          revision_id: value.revisionId,
          revision_number: value.revisionNumber,
          correction_deadline_at: value.correctionDeadlineAt,
          is_active_for_operational_totals: value.isActiveForOperationalTotals
        };
      })();
  return {
    id: value.id, tenant_id: value.tenantId, location_id: value.locationId, version: value.version,
    original_author_id: value.originalAuthorId, created_at: value.createdAt, updated_at: value.updatedAt,
    occurred_at: value.occurredAt, business_date: value.businessDate,
    shift_assignment_id: value.shiftAssignmentId, editable_until: value.editableUntil,
    source_kind: value.sourceKind, status: value.status, economic_event_id: value.economicEventId,
    method: value.method, ...revisionFields
  };
}

function projectFullCancellationSummary(value: PayoutFullCancellationSummarySource | null | undefined, requireNull: boolean) {
  if (value === undefined) return requireNull ? { cancellation: null } : {};
  if (value === null) return { cancellation: null };
  if (!isSafeDropInstant(value.cancelledAt) || !uuid(value.cancelledBy) || normalizedText(value.reason, 4000) === null) {
    throw new TypeError("Payout cancellation projection is inconsistent.");
  }
  return { cancellation: { cancelled_at: value.cancelledAt, cancelled_by: value.cancelledBy, reason: value.reason } };
}

function projectRedactedCancellationSummary(value: PayoutRedactedCancellationSummarySource | null | undefined) {
  if (value === undefined) return {};
  if (value === null) return { cancellation: null };
  if (!isSafeDropInstant(value.cancelledAt) || !uuid(value.cancelledBy)) {
    throw new TypeError("Payout cancellation projection is inconsistent.");
  }
  return { cancellation: { cancelled_at: value.cancelledAt, cancelled_by: value.cancelledBy } };
}

export function projectPayout(value: PayoutSourceProjection): Record<string, unknown> {
  if (value.projection === "restricted") {
    if (!uuid(value.id) || !uuid(value.originalAuthorId) || !Number.isSafeInteger(value.version) || value.version < 1 ||
        !isSafeDropBusinessDate(value.businessDate) || !["active", "cancelled"].includes(value.status) ||
        value.purpose !== "Payroll") throw new TypeError("Payout projection is inconsistent.");
    return { id: value.id, version: value.version, original_author_id: value.originalAuthorId,
      business_date: value.businessDate, status: value.status, purpose: "Payroll", projection: "restricted" };
  }
  const common = projectPayoutCommon(value);
  if (value.projection === "creator_amount") {
    if (value.purpose !== "Payroll" || !validMoney(value.amount)) throw new TypeError("Payout projection is inconsistent.");
    return { ...common, amount: projectMoney(value.amount), purpose: "Payroll", projection: "creator_amount",
      ...projectRedactedCancellationSummary(value.cancellation) };
  }
  if (!validMoney(value.amount) || typeof value.notes !== "string" || value.notes.length > 4000 ||
      !Array.isArray(value.evidenceIds) || value.evidenceIds.length > 20 ||
      value.evidenceIds.some((id) => !uuid(id))) throw new TypeError("Payout projection is inconsistent.");
  const vendorId = value.vendor !== undefined && "vendorId" in value.vendor ? value.vendor.vendorId : undefined;
  const otherName = value.vendor !== undefined && "otherName" in value.vendor ? value.vendor.otherName : undefined;
  const vendorOkay = value.purpose === "Vendor" && (vendorId === undefined) !== (otherName === undefined) &&
    value.invoiceNumber !== undefined && value.paySubjectId === undefined;
  const payrollOkay = value.purpose === "Payroll" && value.paySubjectId !== undefined && value.vendor === undefined &&
    value.invoiceNumber === undefined;
  const ownerOkay = (value.purpose === "Owner Expense" || isAddedCategory(value.purpose)) && value.vendor === undefined && value.invoiceNumber === undefined &&
    value.paySubjectId === undefined;
  if ((!vendorOkay && !payrollOkay && !ownerOkay) || (value.method === "Cash" && value.checkNumber !== undefined) ||
      (vendorId !== undefined && !uuid(vendorId)) || (otherName !== undefined && normalizedText(otherName, 200) === null) ||
      (value.invoiceNumber !== undefined && normalizedText(value.invoiceNumber, 120) === null) ||
      (value.checkNumber !== undefined && normalizedText(value.checkNumber, 80) === null) ||
      (value.paySubjectId !== undefined && !uuid(value.paySubjectId))) throw new TypeError("Payout projection is inconsistent.");
  return { ...common, notes: value.notes, evidence_ids: [...value.evidenceIds], purpose: value.purpose,
    amount: projectMoney(value.amount), ...(vendorId === undefined ? {} : { vendor_id: vendorId }),
    ...(otherName === undefined ? {} : { other_name: otherName }),
    ...(value.invoiceNumber === undefined ? {} : { invoice_number: value.invoiceNumber }),
    ...(value.checkNumber === undefined ? {} : { check_number: value.checkNumber }),
    ...(value.paySubjectId === undefined ? {} : { pay_subject_id: value.paySubjectId }), projection: "authorized",
    ...projectFullCancellationSummary(value.cancellation, value.revisionId !== undefined) };
}

export function projectPayoutPage(items: readonly PayoutSourceProjection[], nextCursor: string | null) {
  return { items: items.map(projectPayout), next_cursor: nextCursor };
}

export function projectPayoutRevision(value: PayoutRevisionSource): Record<string, unknown> {
  const payout = value.payout as PayoutSourceProjection;
  if (!uuid(value.revision_id) || !Number.isSafeInteger(value.revision_number) || value.revision_number < 1 ||
      !Number.isSafeInteger(value.version) || value.version < 1 || !isSafeDropInstant(value.committed_at) ||
      !["created", "corrected", "cancelled"].includes(value.transition) ||
      !uuid(value.actor.id) || !["user", "support", "service"].includes(value.actor.kind) ||
      payout.projection === "restricted") throw new TypeError("Payout revision projection is inconsistent.");
  return {
    revision_id: value.revision_id,
    revision_number: value.revision_number,
    version: value.version,
    committed_at: value.committed_at,
    transition: value.transition,
    actor: { id: value.actor.id, kind: value.actor.kind },
    payout: projectPayout(payout)
  };
}

export function projectPayoutMutationResult(value: PayoutMutationResultSource): Record<string, unknown> {
  return { payout: projectPayout(value.payout), revision: projectPayoutRevision(value.revision) };
}

export function projectPayoutRevisionPage(items: readonly PayoutRevisionSource[], nextCursor: string | null) {
  return { items: items.map(projectPayoutRevision), next_cursor: nextCursor };
}

export function projectPermanentVendor(value: PermanentVendorSourceProjection) {
  if (!uuid(value.id) || !Number.isSafeInteger(value.version) || value.version < 1 ||
      normalizedText(value.name, 200) === null || !Array.isArray(value.locationBindings) ||
      value.locationBindings.length < 1 || value.locationBindings.some((binding) => !uuid(binding.locationId)) ||
      new Set(value.locationBindings.map((binding) => binding.locationId)).size !== value.locationBindings.length) {
    throw new TypeError("Permanent vendor projection is inconsistent.");
  }
  return { id: value.id, version: value.version, name: value.name,
    location_bindings: value.locationBindings.map((binding) => ({ location_id: binding.locationId })) };
}

export function projectPermanentVendorPage(items: readonly PermanentVendorSourceProjection[], nextCursor: string | null) {
  return { items: items.map(projectPermanentVendor), next_cursor: nextCursor };
}
