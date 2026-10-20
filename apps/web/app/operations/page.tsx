import { PncClient } from "./pnc-client";
import { PncReconciliationClient } from "./pnc-reconciliation-client";
import { configureLottery, configureEbt, readAuthorizedLocationAbout } from "@bm/database";
import type { EffectiveGrant, PermissionAction } from "@bm/domain";
import { BusinessShell, RequireLocation, type BusinessShellState } from "../business-shell";
import { OperationsClient } from "./operations-client";
import { policyPool } from "../../lib/server-context";
import { ebtSettingsFailure } from "../../lib/ebt-page";

interface OperationsPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function OperationsPage({ searchParams }: OperationsPageProps) {
  return (
    <BusinessShell active="operations" searchParams={searchParams}>
      {({ selection, current }) => {
        if (selection.kind !== "location") {
          return <RequireLocation selection={selection} />;
        }
        return (
          <OperationsForLocation current={current} locationId={selection.location.locationId}
            locationName={selection.location.name} />
        );
      }}
    </BusinessShell>
  );
}

function grantAllows(grant: EffectiveGrant, locationId: string, action: string, fields: readonly string[]) {
  return grant.feature === "operations" && (grant.locationId === null || grant.locationId === locationId)
    && grant.actions.includes(action as PermissionAction)
    && fields.every((field) => grant.fields.includes("*") || grant.fields.includes(field));
}

async function OperationsForLocation({ current, locationId, locationName }: {
  readonly current: BusinessShellState["current"];
  readonly locationId: string;
  readonly locationName: string;
}) {
  const fields = ["operations.*"] as const;
  const supportOperations = current.policy.support !== undefined
    && current.policy.support.locations.includes(locationId)
    && current.policy.support.recordTypes.includes("operations");
  const supportAllows = (action: string) => supportOperations
    && current.policy.support?.publicActions.includes(action as never) === true
    && fields.every((field) => current.policy.support?.publicFields.includes("*")
      || current.policy.support?.publicFields.includes(field));
  const permissionAllows = (action: string) => current.policy.grants.some((grant) =>
    grantAllows(grant, locationId, action, fields));
  const baseAllows = (action: string) => current.policy.support === undefined
    ? permissionAllows(action) : supportAllows(action);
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
  const canUsePayroll = current.policy.support === undefined
    ? current.policy.grants.some((grant) => grantAllows(grant, locationId, "view", ["operations.*", "payroll"]))
    : supportOperations && (current.policy.support?.publicFields.includes("*")
      || (current.policy.support?.publicFields.includes("operations.*")
        && current.policy.support?.publicFields.includes("payroll")));
  const canViewEvidence = current.policy.membership?.role === "primary_owner"
    || current.policy.membership?.role === "partner"
    || current.policy.grants.some((grant) => grant.feature === "evidence"
      && (grant.locationId === null || grant.locationId === locationId)
      && grant.actions.includes("view"));
  const accessMessage = !baseAllows("view") ? "Operations permission missing."
    : !canCreate ? "Operations creation permission missing." : "";
  const ebt = await configureEbt(policyPool(), { sessionId:current.session.session.id,locationId,
    ...(current.policy.supportGrantId===undefined?{}:{supportGrantId:current.policy.supportGrantId}) }).catch(ebtSettingsFailure);
  const lottery = await configureLottery(policyPool(), { sessionId:current.session.session.id,locationId,
    ...(current.policy.supportGrantId===undefined?{}:{supportGrantId:current.policy.supportGrantId}) }).catch(()=>null);
  return <>
    {lottery===null && <p role="alert">Lottery settings are unavailable under your current access.</p>}
    {"error" in ebt && <p role="alert">{ebt.error}</p>}
    {canView && <PncClient key={'pnc-'+locationId} locationId={locationId} canCreate={canCreate||baseAllows('approve')} canReview={baseAllows('approve')} />}
    {canView && <PncReconciliationClient key={'pnc-comparison-'+locationId} locationId={locationId} />}
    <OperationsClient lotteryAvailable={lottery!==null} lotteryEnabled={lottery?.enabled??false} lotterySettingsVersion={lottery?.version??0} canLotterySettings={baseAllows("manage_settings")} ebtEnabled={"enabled" in ebt && ebt.enabled} key={locationId} locationId={locationId} locationName={locationName}
    defaultBusinessDate={about?.current_business_date ?? ""} canView={canView}
    timezone={about?.timezone ?? "UTC"} businessDayCutoff={about?.business_day_cutoff ?? "00:00:00"}
    evaluatedAt={new Date().toISOString()}
    canCreate={canCreate} canEdit={canEdit} canCancel={canCancel}
    canViewEvidence={canViewEvidence} canUsePayroll={canUsePayroll}
    isEmployee={employee} membershipId={current.policy.membership?.membershipId ?? ""}
    accessMessage={accessMessage} />
  </>;
}
