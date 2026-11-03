import type { AuthenticatedPolicyContext } from "@bm/database";

export interface OperationsAccessPresetGrant {
  readonly locationId: string;
  readonly feature: "operations" | "schedules";
  readonly actions: readonly string[];
  readonly fields: readonly string[];
  readonly canDelegate: boolean;
}

export function operationsAccessPreset(locationId: string, kind: "employee" | "manager" | "manager_no_payroll", includeCancel: boolean): readonly OperationsAccessPresetGrant[] {
  return [{
    locationId,
    feature: "operations",
    actions: ["view", "create", "edit", ...(includeCancel ? ["cancel"] : [])],
    fields: ["operations.*"],
    canDelegate: kind !== "employee"
  }, {
    locationId,
    feature: "schedules",
    actions: ["view", "create", "edit", "cancel", ...(kind !== "employee" ? ["approve"] : [])],
    fields: kind !== "employee" ? ["schedule", "operations.*"] : ["operations.*"],
    canDelegate: kind !== "employee"
  }];
}

function scopedGrant(policy: AuthenticatedPolicyContext, locationId: string, feature: "operations" | "schedules") {
  return policy.grants.find((grant) => grant.feature === feature && grant.locationId === locationId
    && grant.canDelegate);
}

export function hasBoundedManagerSetupAuthority(policy: AuthenticatedPolicyContext, locationId: string): boolean {
  if (policy.membership?.role !== "manager") return false;
  const operations = scopedGrant(policy, locationId, "operations");
  const schedules = scopedGrant(policy, locationId, "schedules");
  return operations !== undefined && schedules !== undefined
    && ["view", "create", "edit"].every((action) => operations.actions.includes(action as never))
    && (operations.fields.includes("*") || operations.fields.includes("operations.*"))
    && ["view", "create", "edit", "cancel", "approve"].every((action) => schedules.actions.includes(action as never))
    && (schedules.fields.includes("*") || (schedules.fields.includes("schedule")
      && schedules.fields.includes("operations.*")));
}

export function canUseLocationAccessSetup(policy: AuthenticatedPolicyContext, locationId: string): boolean {
  return policy.membership?.role === "primary_owner" || policy.membership?.role === "partner"
    || hasBoundedManagerSetupAuthority(policy, locationId);
}
