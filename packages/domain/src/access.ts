import {
  deriveSupportActions,
  deriveSupportFeatures,
  type SupportAction,
  type SupportRecordType
} from "./support.js";

export const permissionActions = [
  "view", "create", "edit", "cancel", "approve", "export", "manage_settings", "manage_assignments"
] as const;

export type PermissionAction = typeof permissionActions[number];

export const permissionFeatures = [
  "about", "profitability", "margins", "payroll", "employee_rates", "bank_card_data",
  "financial_reports", "tax_review_flags", "integration_settings", "support_grants",
  "memberships", "location_assignments", "permissions", "evidence", "schedules",
  "operations", "advances", "retention", "sales_categories"
] as const;

export type PermissionFeature = typeof permissionFeatures[number];

export interface EffectiveGrant {
  readonly locationId: string | null;
  readonly feature: PermissionFeature;
  readonly actions: readonly PermissionAction[];
  readonly fields: readonly string[];
  readonly canDelegate: boolean;
}

export interface PermissionRequest {
  readonly locationId?: string;
  readonly feature: PermissionFeature;
  readonly action: PermissionAction;
  readonly fields?: readonly string[];
  readonly mutation?: boolean;
  readonly protectedOwnerMutation?: boolean;
}

export interface ActiveSupportAccess {
  readonly scopeContractVersion: number;
  readonly mode: "READ_ONLY" | "FULL";
  readonly locations: readonly string[];
  readonly recordTypes: readonly SupportRecordType[];
  readonly publicActions: readonly SupportAction[];
  readonly publicFields: readonly string[];
}

export interface AuthorizationSubject {
  readonly grants: readonly EffectiveGrant[];
  readonly support?: ActiveSupportAccess;
}

export interface AuthorizationDecision {
  readonly allowed: boolean;
  readonly reason: "granted" | "support_granted" | "denied_by_default" | "read_only" | "protected_owner";
}

function fieldsAllowed(allowed: readonly string[], requested: readonly string[]): boolean {
  return requested.length === 0 || requested.every((field) =>
    allowed.includes("*") || allowed.includes(field) ||
    (field === "*" && allowed.includes("public-literal:*"))
  );
}

function supportFieldsAllowed(allowed: readonly string[], requested: readonly string[]): boolean {
  return requested.length === 0 || requested.every((field) => allowed.includes(field));
}

export function authorize(
  subject: AuthorizationSubject,
  request: PermissionRequest
): AuthorizationDecision {
  if (request.protectedOwnerMutation === true) return { allowed: false, reason: "protected_owner" };
  if (subject.support !== undefined) {
    if (subject.support.scopeContractVersion !== 1) {
      return { allowed: false, reason: "denied_by_default" };
    }
    if (subject.support.mode === "READ_ONLY" && (request.mutation === true || !["view", "export"].includes(request.action))) {
      return { allowed: false, reason: "read_only" };
    }
    const locationAllowed = request.locationId !== undefined &&
      subject.support.locations.includes(request.locationId);
    const allowed = locationAllowed && deriveSupportFeatures(subject.support.recordTypes).includes(request.feature) &&
      deriveSupportActions(subject.support.publicActions).includes(request.action) &&
      supportFieldsAllowed(subject.support.publicFields, request.fields ?? []);
    return { allowed, reason: allowed ? "support_granted" : "denied_by_default" };
  }
  const allowed = subject.grants.some((grant) =>
    grant.feature === request.feature &&
    (grant.locationId === null || grant.locationId === request.locationId) &&
    grant.actions.includes(request.action) &&
    fieldsAllowed(grant.fields, request.fields ?? [])
  );
  return { allowed, reason: allowed ? "granted" : "denied_by_default" };
}

export function canDelegateGrant(
  actorMembershipId: string,
  subjectMembershipId: string,
  actorGrants: readonly EffectiveGrant[],
  proposed: EffectiveGrant
): boolean {
  if (actorMembershipId === subjectMembershipId) return false;
  return actorGrants.some((grant) =>
    grant.canDelegate && grant.feature === proposed.feature &&
    (grant.locationId === proposed.locationId ||
      (["about", "evidence", "schedules", "operations", "sales_categories", "financial_reports"].includes(grant.feature) &&
        grant.locationId === null && proposed.locationId !== null)) &&
    proposed.actions.every((action) => grant.actions.includes(action)) &&
    proposed.fields.every((field) => grant.fields.includes("*") || grant.fields.includes(field)) &&
    (!proposed.canDelegate || grant.canDelegate)
  );
}

export const OWN_ENTRY_CORRECTION_WINDOW_HOURS = 36;
const OWN_ENTRY_CORRECTION_WINDOW_MILLISECONDS =
  OWN_ENTRY_CORRECTION_WINDOW_HOURS * 60 * 60 * 1000;

export interface OwnEntryPolicyFacts {
  readonly subjectMembershipId: string;
  readonly originalAuthorMembershipId: string;
  readonly originalCreatedAt: string;
  readonly source: "manual" | "extracted" | "system";
  readonly state: "active" | "cancelled";
}

export interface OwnEntryPolicySubject {
  readonly currentMembershipId: string;
  readonly membershipActive: boolean;
}

export type OwnEntryReadDecision =
  | { readonly allowed: true; readonly reason: "original_author_self" }
  | {
    readonly allowed: false;
    readonly reason: "membership_inactive" | "not_subject_self" | "not_original_author";
  };

export type OwnEntryCorrectionDecision =
  | {
    readonly allowed: true;
    readonly reason: "within_original_window";
    readonly editableUntil: string;
  }
  | {
    readonly allowed: false;
    readonly reason:
      | OwnEntryReadDecision["reason"]
      | "not_manual"
      | "already_cancelled"
      | "invalid_original_created_at"
      | "invalid_evaluation_time"
      | "before_original_save"
      | "original_window_expired";
    readonly editableUntil: string | null;
  };

export function evaluateOwnEntryRead(
  subject: OwnEntryPolicySubject,
  entry: OwnEntryPolicyFacts
): OwnEntryReadDecision {
  if (!subject.membershipActive) return { allowed: false, reason: "membership_inactive" };
  if (entry.subjectMembershipId !== subject.currentMembershipId) {
    return { allowed: false, reason: "not_subject_self" };
  }
  if (entry.originalAuthorMembershipId !== subject.currentMembershipId) {
    return { allowed: false, reason: "not_original_author" };
  }
  return { allowed: true, reason: "original_author_self" };
}

export function evaluateOwnEntryCorrection(input: {
  readonly subject: OwnEntryPolicySubject;
  readonly entry: OwnEntryPolicyFacts;
  /** A server-derived instant. Never populate this from an untrusted request body. */
  readonly evaluatedAt: string;
}): OwnEntryCorrectionDecision {
  const read = evaluateOwnEntryRead(input.subject, input.entry);
  if (!read.allowed) return { ...read, editableUntil: null };
  if (input.entry.source !== "manual") {
    return { allowed: false, reason: "not_manual", editableUntil: null };
  }
  if (input.entry.state === "cancelled") {
    return { allowed: false, reason: "already_cancelled", editableUntil: null };
  }
  const createdAt = Date.parse(input.entry.originalCreatedAt);
  if (!Number.isFinite(createdAt)) {
    return { allowed: false, reason: "invalid_original_created_at", editableUntil: null };
  }
  const evaluatedAt = Date.parse(input.evaluatedAt);
  const editableUntilMilliseconds = createdAt + OWN_ENTRY_CORRECTION_WINDOW_MILLISECONDS;
  if (!Number.isFinite(editableUntilMilliseconds)) {
    return { allowed: false, reason: "invalid_original_created_at", editableUntil: null };
  }
  const editableUntil = new Date(editableUntilMilliseconds).toISOString();
  if (!Number.isFinite(evaluatedAt)) {
    return { allowed: false, reason: "invalid_evaluation_time", editableUntil };
  }
  if (evaluatedAt < createdAt) {
    return { allowed: false, reason: "before_original_save", editableUntil };
  }
  return evaluatedAt < editableUntilMilliseconds
    ? { allowed: true, reason: "within_original_window", editableUntil }
    : { allowed: false, reason: "original_window_expired", editableUntil };
}
