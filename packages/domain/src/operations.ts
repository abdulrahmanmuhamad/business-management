export const safeDropCategoryValues = ["PNC Safe", "Reg Safe", "Liquid Cash"] as const;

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

export type SafeDropCategoryValue = typeof safeDropCategoryValues[number];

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
  if (body === null || !isSafeDropInstant(body.occurred_at) ||
      (body.shift_assignment_id !== null && !uuid(body.shift_assignment_id)) ||
      (body.notes !== undefined && (typeof body.notes !== "string" || body.notes.length > 4000)) ||
      !safeDropCategoryValues.includes(body.category as SafeDropCategoryValue) ||
      (body.pnc_machine_id !== null && !uuid(body.pnc_machine_id))) return null;
  if (!Object.hasOwn(body, "shift_assignment_id") || !Object.hasOwn(body, "pnc_machine_id")) return null;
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
  const pncMachineId = body.pnc_machine_id as string | null;
  if ((category === "PNC Safe") !== (pncMachineId !== null)) return null;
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
    pnc_machine_id: value.pncMachineId
  };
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
