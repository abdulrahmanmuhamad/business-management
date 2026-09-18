import type { PermissionAction, PermissionFeature } from "./access.js";

export const supportModes = ["READ_ONLY", "FULL"] as const;
export type SupportMode = typeof supportModes[number];

export const supportActions = [
  "view", "create", "edit", "cancel", "approve", "export", "settings"
] as const;
export type SupportAction = typeof supportActions[number];

export const supportRecordTypes = [
  "operations", "payroll", "advances", "scheduling", "locations", "business_roles",
  "reports", "evidence", "retention"
] as const;
export type SupportRecordType = typeof supportRecordTypes[number];

/**
 * Reviewed compatibility projection used by every support command. Public
 * record types remain authoritative; these features exist only for older
 * authorization consumers while they migrate to record-type checks.
 */
export const supportRecordTypeFeatures: Readonly<
  Record<SupportRecordType, readonly PermissionFeature[]>
> = {
  operations: ["operations"],
  payroll: ["payroll", "employee_rates"],
  advances: ["advances"],
  scheduling: ["schedules"],
  locations: ["about"],
  business_roles: ["memberships", "location_assignments", "permissions"],
  reports: ["financial_reports"],
  evidence: ["evidence"],
  retention: ["retention"]
};

export function supportActionToPermission(action: SupportAction): PermissionAction {
  return action === "settings" ? "manage_settings" : action;
}

export function deriveSupportFeatures(
  recordTypes: readonly SupportRecordType[]
): readonly PermissionFeature[] {
  return [...new Set(recordTypes.flatMap((recordType) => supportRecordTypeFeatures[recordType]))];
}

export function deriveSupportActions(
  actions: readonly SupportAction[]
): readonly PermissionAction[] {
  return actions.map(supportActionToPermission);
}

/** Public `"*"` is a literal field label, never the legacy wildcard. */
export function deriveSupportFields(fields: readonly string[]): readonly string[] {
  return fields.map((field) => field === "*" ? "public-literal:*" : field);
}

export interface PublicSupportGrant {
  readonly id: string;
  readonly version: number;
  readonly administrator_id: string;
  readonly location_ids: readonly string[];
  readonly actions: readonly SupportAction[];
  readonly fields: readonly string[];
  readonly starts_at: string;
  readonly ends_at: string;
  readonly state: "requested" | "approved" | "revoked" | "expired";
  readonly approved_by: string | null;
  readonly mode: SupportMode;
  readonly record_types: readonly SupportRecordType[];
  readonly notes?: string;
}

export interface SupportMutationReceipt {
  readonly id: string;
  readonly version: number;
  readonly status: "cancelled";
  readonly request_id: string;
}
