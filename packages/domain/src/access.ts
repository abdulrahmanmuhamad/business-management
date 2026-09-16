export const permissionActions = [
  "view", "create", "edit", "cancel", "approve", "export", "manage_settings", "manage_assignments"
] as const;

export type PermissionAction = typeof permissionActions[number];

export const permissionFeatures = [
  "about", "profitability", "margins", "payroll", "employee_rates", "bank_card_data",
  "financial_reports", "tax_review_flags", "integration_settings", "support_grants",
  "memberships", "location_assignments", "permissions", "evidence", "schedules"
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
  readonly mode: "READ_ONLY" | "FULL";
  readonly locations: readonly string[];
  readonly features: readonly string[];
  readonly actions: readonly PermissionAction[];
  readonly fields: readonly string[];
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
  return requested.length === 0 || requested.every((field) => allowed.includes("*") || allowed.includes(field));
}

export function authorize(
  subject: AuthorizationSubject,
  request: PermissionRequest
): AuthorizationDecision {
  if (request.protectedOwnerMutation === true) return { allowed: false, reason: "protected_owner" };
  if (subject.support !== undefined) {
    if (subject.support.mode === "READ_ONLY" && (request.mutation === true || !["view", "export"].includes(request.action))) {
      return { allowed: false, reason: "read_only" };
    }
    const locationAllowed = request.locationId !== undefined &&
      subject.support.locations.includes(request.locationId);
    const allowed = locationAllowed && subject.support.features.includes(request.feature) &&
      subject.support.actions.includes(request.action) && fieldsAllowed(subject.support.fields, request.fields ?? []);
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
      (["evidence", "schedules"].includes(grant.feature) &&
        grant.locationId === null && proposed.locationId !== null)) &&
    proposed.actions.every((action) => grant.actions.includes(action)) &&
    proposed.fields.every((field) => grant.fields.includes("*") || grant.fields.includes(field)) &&
    (!proposed.canDelegate || grant.canDelegate)
  );
}
