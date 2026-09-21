import { OwnerDemoShell } from "../owner-demo-shell";
import { ownerDemoPageContext } from "../../lib/owner-demo-page";
import { isOwnerDemoManifestError, readOwnerDemoLocation } from "../../lib/owner-demo-manifest";
import { evidenceLocationActionAllowed } from "../../lib/evidence-security";
import { OperationsWorkspace } from "./operations-workspace";

interface Props { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }

export default async function OperationsPage({ searchParams }: Props) {
  const context = await ownerDemoPageContext(searchParams, "/operations");
  const { current, selection } = context;
  const locationId = selection.kind === "location" ? selection.location.locationId : null;
  let details: { businessDate: string; pncMachineId: string | null; evidenceId: string | null; payrollSubjectId: string | null } | null = null;
  let manifestError: string | null = null;
  if (locationId !== null && current.policy.tenantId !== undefined) {
    try {
      const fixture = await readOwnerDemoLocation(locationId);
      details = fixture === null ? null : { businessDate: fixture.businessDate, pncMachineId: fixture.pncMachineId,
        evidenceId: fixture.evidenceId, payrollSubjectId: fixture.payrollSubjectId };
    } catch (error) {
      if (!isOwnerDemoManifestError(error)) throw error;
      manifestError = error.userMessage;
    }
  }
  const canMutate = current.policy.support === undefined || current.policy.support.mode === "FULL";
  const canViewEvidence = locationId !== null && evidenceLocationActionAllowed(current.policy, locationId, "view");
  const canMutateEvidence = locationId !== null && evidenceLocationActionAllowed(current.policy, locationId, "create");
  return <OwnerDemoShell {...context} active="operations" path="/operations">
    <div className="page-title"><p className="eyebrow">Operations</p><h1>Daily money movement</h1><p>Safe Drops, permanent vendors, and payouts use the current authorized location. Amounts are exact decimal values.</p></div>
    {manifestError !== null ? <section className="workspace-panel" role="alert"><h2>Demo data unavailable</h2><p>{manifestError}</p></section> :
      locationId === null || details === null ? <section className="workspace-panel"><h2>Choose one location</h2><p>Operations stay location-specific. Select a location above; no all-location totals are calculated here.</p></section> :
      <OperationsWorkspace locationId={locationId} {...details} evidenceId={canViewEvidence ? details.evidenceId : null}
        canMutate={canMutate} canViewEvidence={canViewEvidence} canMutateEvidence={canMutateEvidence}
        availableLocations={context.locations.map((location) => ({ id: location.locationId, name: location.name }))} />}
  </OwnerDemoShell>;
}
