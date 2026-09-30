import { evaluateLiveLocationAccess, readAuthorizedLocationAbout } from "@bm/database";
import type { EffectiveGrant, PermissionAction } from "@bm/domain";
import { BusinessShell, RequireLocation, type BusinessShellState } from "../business-shell";
import { OperationsClient } from "./operations-client";
import { policyPool } from "../../lib/server-context";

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
  const live = async (action: "view" | "create" | "edit" | "cancel") => !employee ||
    (await evaluateLiveLocationAccess(policyPool(), {
      sessionId: current.session.session.id,
      locationId,
      action,
      fields
    })).allowed;
  const [about, liveView, liveCreate, liveEdit, liveCancel] = await Promise.all([
    readAuthorizedLocationAbout(policyPool(), {
      tenantId: current.policy.tenantId as string,
      actorUserId: current.session.user.id,
      locationId,
      ...(current.policy.supportGrantId === undefined ? {} : { supportGrantId: current.policy.supportGrantId })
    }),
    live("view"), live("create"), live("edit"), live("cancel")
  ]);
  const canView = baseAllows("view") && liveView;
  const canCreate = baseAllows("create") && liveCreate;
  const canEdit = baseAllows("edit") && liveEdit;
  const canCancel = baseAllows("cancel") && liveCancel;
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
    : employee && !liveView ? "Outside published shift or coverage window."
    : !canCreate ? "Operations creation permission missing." : "";
  return <OperationsClient key={locationId} locationId={locationId} locationName={locationName}
    defaultBusinessDate={about?.current_business_date ?? ""} canView={canView}
    timezone={about?.timezone ?? "UTC"} businessDayCutoff={about?.business_day_cutoff ?? "00:00:00"}
    evaluatedAt={new Date().toISOString()}
    canCreate={canCreate} canEdit={canEdit} canCancel={canCancel}
    canViewEvidence={canViewEvidence} canUsePayroll={canUsePayroll}
    isEmployee={employee} membershipId={current.policy.membership?.membershipId ?? ""}
    accessMessage={accessMessage} />;
}
