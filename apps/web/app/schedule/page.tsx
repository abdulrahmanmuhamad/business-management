import { ownerDemoPageContext } from "../../lib/owner-demo-page";
import { readOwnerDemoLocation } from "../../lib/owner-demo-manifest";
import { OwnerDemoShell } from "../owner-demo-shell";
import { ScheduleWorkspace } from "./schedule-workspace";

interface Props { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }
export default async function SchedulePage({ searchParams }: Props) {
  const context = await ownerDemoPageContext(searchParams, "/schedule"); const { current, selection } = context;
  const locationId = selection.kind === "location" ? selection.location.locationId : null;
  const employeeView = current.policy.membership?.role === "employee";
  let details: { employeeMembershipId: string | null; timezone: string; initialAssignments: readonly { id: string; local_date: string; starts_at: string; ends_at: string; location_label: string; responsibilities: readonly string[]; state: string }[]; coverage: readonly { id: string; version: number; startsAt: string; endsAt: string; status: string; label: string }[] } | null = null;
  if (locationId !== null && current.policy.tenantId !== undefined) {
    const fixture = await readOwnerDemoLocation(locationId);
    details = fixture === null ? null : { employeeMembershipId: fixture.employeeMembershipId,
      timezone: fixture.timezone, initialAssignments: fixture.assignments ?? [], coverage: fixture.coverage };
  }
  const canMutate = !employeeView && (current.policy.support === undefined || current.policy.support.mode === "FULL");
  return <OwnerDemoShell {...context} active="schedule" path="/schedule"><div className="page-title"><p className="eyebrow">Schedule</p><h1>{employeeView ? "My Schedule" : "Schedules and coverage"}</h1><p>Published shifts control work access; grace time alone never grants operational authority.</p></div>
    {locationId === null || details === null ? <section className="workspace-panel"><h2>Choose one location</h2><p>Schedule publication and coverage are managed one location at a time.</p></section> : <ScheduleWorkspace locationId={locationId} employeeView={employeeView} canMutate={canMutate} {...details} />}</OwnerDemoShell>;
}
