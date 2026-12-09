import { authorize, type PermissionAction, type PermissionFeature } from "@bm/domain";

export interface WorkforceCapabilities {
  readonly canViewAssignments: boolean;
  readonly canViewLocationRecords: boolean;
  readonly canViewWeeklyManagement: boolean;
  readonly canCreateManagerTime: boolean;
  readonly canCreateManagerUnscheduled: boolean;
  readonly canCorrectLocationRecords: boolean;
  readonly canReviewUnscheduled: boolean;
  readonly canCorrectUnscheduled: boolean;
  readonly canManageEmployeeLocations: boolean;
  readonly canManageRates: boolean;
  readonly canManagePaydays: boolean;
  readonly canDiscoverPeople: boolean;
  readonly canDiscoverMemberships: boolean;
}

export function workforceCapabilities(
  policy: Parameters<typeof authorize>[0] & { readonly support?: Parameters<typeof authorize>[0]["support"] },
  locationId: string
): WorkforceCapabilities {
  const allowed = (feature: PermissionFeature, action: PermissionAction, fields: readonly string[] = ["operations.*"]) =>
    authorize({ grants: policy.grants, ...(policy.support === undefined ? {} : { support: policy.support }) },
      { locationId, feature, action, fields, mutation: !["view", "export"].includes(action) }).allowed;
  const viewOperations = allowed("operations", "view");
  const viewSchedules = allowed("schedules", "view", ["schedule"]);
  return {
    canViewAssignments: viewSchedules,
    canViewLocationRecords: viewOperations,
    canViewWeeklyManagement: viewOperations && viewSchedules,
    canCreateManagerTime: allowed("operations", "create"),
    // The canonical unscheduled-work command requires both Operations fields in the same create grant.
    canCreateManagerUnscheduled: allowed("operations", "create", ["operations.*", "payroll"]),
    canCorrectLocationRecords: allowed("operations", "edit"),
    // The list/detail use Operations view; the decision uses Operations approve.
    // Payroll-feature approval is not part of either server authorization chain.
    canReviewUnscheduled: viewOperations && allowed("operations", "approve"),
    canCorrectUnscheduled: allowed("operations", "edit", ["operations.*", "payroll"]),
    canManageEmployeeLocations: allowed("location_assignments", "manage_assignments", []),
    canManageRates: allowed("employee_rates", "edit", ["payroll.*"]),
    canManagePaydays: allowed("payroll", "manage_settings", ["payroll.*"]),
    canDiscoverPeople: allowed("operations", "view", ["operations.*", "payroll"]),
    canDiscoverMemberships: allowed("memberships", "view", []) &&
      allowed("location_assignments", "manage_assignments", [])
  };
}
