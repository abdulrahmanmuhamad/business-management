import { DailyWorkspace } from "./daily-workspace";
import { dailyDate, dailyModule } from "../../lib/daily-context";
import { loadReportDuty, posCapabilities } from "../../lib/pos-capabilities";
import { employeeReportDuties } from "../../lib/report-duties";
import { evidenceLocationActionAllowed } from "../../lib/evidence-security";

import { configureLottery, configureEbt, evaluateLiveLocationAccess, getMyShiftStatus, readAuthorizedLocationAbout } from "@bm/database";
import { ShiftLocked, ShiftWindowNotice } from "./shift-lock";
import { authorize, type PermissionAction } from "@bm/domain";
import { BusinessShell, RequireLocation, type BusinessShellState } from "../business-shell";

import { policyPool } from "../../lib/server-context";
import { ebtSettingsFailure } from "../../lib/ebt-page";

interface OperationsPageProps {
  readonly searchParams: Promise<{ readonly date?: string; readonly module?: string; readonly section?: string; readonly location?: string | readonly string[] }>;
}

export default async function OperationsPage({ searchParams }: OperationsPageProps) {
  const query = await searchParams;
  return (
    <BusinessShell active={query.module === "pnc" ? "pnc" : query.section === "vendors" ? "vendors" : "operations"} searchParams={searchParams}>
      {({ selection, current }) => {
        if (selection.kind !== "location") {
          return <RequireLocation selection={selection} />;
        }
        return (
          <OperationsForLocation query={query} current={current} locationId={selection.location.locationId}
            locationName={selection.location.name} />
        );
      }}
    </BusinessShell>
  );
}

async function OperationsForLocation({ query, current, locationId, locationName }: {
  readonly query: { readonly date?: string; readonly module?: string };
  readonly current: BusinessShellState["current"];
  readonly locationId: string;
  readonly locationName: string;
}) {
  const fields = ["operations.*"] as const;
  const baseAllows = (action: PermissionAction) => authorize({ grants: current.policy.grants,
    ...(current.policy.support === undefined ? {} : { support: current.policy.support }) },
    { locationId, feature: "operations", action, fields, mutation: action !== "view" }).allowed;
  const employee = current.policy.membership?.role === "employee";
  const about = await readAuthorizedLocationAbout(policyPool(), {
    tenantId: current.policy.tenantId as string,
    actorUserId: current.session.user.id,
    locationId,
    ...(current.policy.supportGrantId === undefined ? {} : { supportGrantId: current.policy.supportGrantId })
  });
  const canView = baseAllows("view");
  const canCreate = baseAllows("create");
  const canEdit = baseAllows("edit");
  const canCancel = baseAllows("cancel");
  const canUsePayroll = authorize({ grants: current.policy.grants,
    ...(current.policy.support === undefined ? {} : { support: current.policy.support }) },
    { locationId, feature: "operations", action: "view", fields: ["operations.*", "payroll"] }).allowed;
  const canViewEvidence = evidenceLocationActionAllowed(current.policy, locationId, "view");
  const accessMessage = !baseAllows("view") ? "Operations permission missing."
    : !canCreate ? "Operations creation permission missing." : "";
  const ebt = await configureEbt(policyPool(), { sessionId:current.session.session.id,locationId,
    ...(current.policy.supportGrantId===undefined?{}:{supportGrantId:current.policy.supportGrantId}) }).catch(ebtSettingsFailure);
  const lottery = await configureLottery(policyPool(), { sessionId:current.session.session.id,locationId,
    ...(current.policy.supportGrantId===undefined?{}:{supportGrantId:current.policy.supportGrantId}) }).catch(()=>null);
  const live = employee && canCreate ? await evaluateLiveLocationAccess(policyPool(), {
    sessionId: current.session.session.id, locationId, action: "create", fields: ["operations.*"]
  }).catch(() => null) : null;
  const defaultDate = about?.current_business_date ?? "";
  const timezone = about?.timezone ?? "UTC";
  // Shift-only entry (D-44): an employee off shift at a location with the switch on sees the locked page.
  // The database refuses the entries either way; this only keeps the screen honest.
  const shift = employee && current.policy.supportGrantId === undefined
    ? await getMyShiftStatus(policyPool(), { sessionId: current.session.session.id, locationId }).catch(() => null) : null;
  if (shift?.locked === true) return <ShiftLocked status={shift} locationName={locationName} timezone={timezone} />;
  const reportDuty = await loadReportDuty(current, locationId);
  const reportDuties = employee && current.policy.supportGrantId === undefined ? await employeeReportDuties(current.session.session.id, [locationId]) : undefined;
  return <>{shift?.shift_only === true && <ShiftWindowNotice status={shift} timezone={timezone} />}<DailyWorkspace key={locationId} initialDate={dailyDate(query.date, defaultDate)} initialModule={dailyModule(query.module)}
    posAuthorityContext={`${current.session.user.id}:${current.session.session.id}:${current.policy.supportGrantId ?? "member"}`}
    restaurant={about?.location_type === "restaurant"} pos={posCapabilities(current.policy, locationId, reportDuty)} reportDuties={reportDuties}
    actorId={current.session.user.id} fuelLateCorrection={current.policy.membership?.role === "primary_owner" || current.policy.membership?.role === "partner" || current.policy.support?.mode === "FULL"}
    canApprove={baseAllows("approve")} fuelCreate={canCreate && (!employee || live?.allowed === true && live.authority === "published_assignment")}
    fuelShift={live?.authority === "published_assignment" ? live.authorityId : null} ebtAvailable={!("error" in ebt)}
    operations={{ lotteryAvailable: lottery !== null, lotteryEnabled: lottery?.enabled ?? false,
      lotterySettingsVersion: lottery?.version ?? 0, canLotterySettings: baseAllows("manage_settings") && !employee,
      canManageVendors: !employee && authorize(current.policy, { locationId, feature: 'operations', action: 'manage_settings', fields: ['operations.vendors'], mutation: true }).allowed,
      ebtEnabled: "enabled" in ebt && ebt.enabled, locationId, locationName, defaultBusinessDate: defaultDate,
      canView, timezone, businessDayCutoff: about?.business_day_cutoff ?? "00:00:00",
      evaluatedAt: new Date().toISOString(), canCreate, canEdit, canCancel, canViewEvidence, canUploadEvidence: evidenceLocationActionAllowed(current.policy, locationId, "create"), canUsePayroll,
      isEmployee: employee, membershipId: current.policy.membership?.membershipId ?? "", accessMessage }} /></>;
}
