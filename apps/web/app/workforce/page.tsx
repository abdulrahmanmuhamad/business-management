import { authorize, type PermissionAction, type PermissionFeature } from "@bm/domain";
import { BusinessShell, RequireLocation } from "../business-shell";
import { WorkforceClient, type WorkforceCapabilities } from "./workforce-client";

interface WorkforcePageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function WorkforcePage({ searchParams }: WorkforcePageProps) {
  return (
    <BusinessShell active="workforce" searchParams={searchParams}>
      {({ selection,current }) => selection.kind === "location" ? (
        <WorkforceClient key={selection.location.locationId} locationId={selection.location.locationId} locationName={selection.location.name}
          capabilities={workforceCapabilities(current.policy, selection.location.locationId)} />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}

function workforceCapabilities(
  policy: Parameters<typeof authorize>[0] & { readonly support?: Parameters<typeof authorize>[0]["support"] },
  locationId: string
): WorkforceCapabilities {
  const allowed = (feature: PermissionFeature, action: PermissionAction, fields: readonly string[] = ["operations.*"]) =>
    authorize({ grants: policy.grants, ...(policy.support === undefined ? {} : { support: policy.support }) },
      { locationId, feature, action, fields, mutation: !["view", "export"].includes(action) }).allowed;
  const viewOperations = allowed("operations", "view");
  return {
    canViewAssignments: allowed("schedules", "view", ["schedule"]),
    canViewLocationRecords: viewOperations,
    canCreateManagerTime: allowed("operations", "create"),
    canCreateManagerUnscheduled: allowed("operations", "create") && allowed("payroll", "create", ["payroll.*"]),
    canCorrectLocationRecords: allowed("operations", "edit"),
    canReviewUnscheduled: allowed("operations", "approve") && allowed("payroll", "approve", ["payroll.*"]),
    canManageEmployeeLocations: allowed("location_assignments", "manage_assignments", []),
    canManageRates: allowed("employee_rates", "edit", ["payroll.*"]),
    canManagePaydays: allowed("payroll", "manage_settings", ["payroll.*"]),
    canDiscoverPeople: allowed("operations", "view", ["operations.*", "payroll"]),
    canDiscoverMemberships: allowed("memberships", "view", []) &&
      allowed("location_assignments", "manage_assignments", [])
  };
}
