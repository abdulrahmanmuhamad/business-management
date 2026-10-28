import { readAuthorizedLocationAbout } from "@bm/database";
import { authorize, type PermissionAction, type PermissionFeature } from "@bm/domain";
import { policyPool } from "../../lib/server-context";
import { BusinessShell, RequireLocation, type BusinessShellState } from "../business-shell";
import { WorkforceClient, type WorkforceCapabilities } from "./workforce-client";
import { PersonalHours } from './personal-hours';

interface WorkforcePageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function WorkforcePage({ searchParams }: WorkforcePageProps) {
  return (
    <BusinessShell active="workforce" searchParams={searchParams}>
      {({ selection,current,role }) => selection.kind === 'none' && role === 'employee' ? <PersonalHours key={`${current.session.user.id}:${current.policy.tenantId}`} /> : selection.kind === "location" ? (
        <WorkforceForLocation current={current} locationId={selection.location.locationId}
          locationName={selection.location.name} />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}

async function WorkforceForLocation({ current, locationId, locationName }: {
  readonly current: BusinessShellState["current"];
  readonly locationId: string;
  readonly locationName: string;
}) {
  const about = await readAuthorizedLocationAbout(policyPool(), {
    tenantId: current.policy.tenantId as string,
    actorUserId: current.session.user.id,
    locationId,
    ...(current.policy.supportGrantId === undefined ? {} : { supportGrantId: current.policy.supportGrantId })
  });
  return <WorkforceClient key={locationId} locationId={locationId} locationName={locationName}
    timezone={about?.timezone ?? "UTC"}
    personal={current.policy.membership?.role === 'employee'}
    capabilities={workforceCapabilities(current.policy, locationId)} />;
}

function workforceCapabilities(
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
