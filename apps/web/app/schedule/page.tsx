import { readAuthorizedLocationAbout } from "@bm/database";
import { BusinessShell, RequireLocation, type BusinessShellState } from "../business-shell";
import { ScheduleClient } from "./schedule-client";
import { policyPool } from "../../lib/server-context";
import { EmployeeSchedule } from '../employee-schedule';

interface SchedulePageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function SchedulePage({ searchParams }: SchedulePageProps) {
  return (
    <BusinessShell active="schedule" searchParams={searchParams}>
      {({ selection,current,role }) => role === 'employee' ? <EmployeeSchedule key={`${current.session.user.id}:${current.policy.tenantId}`} preferredLocationId={selection.value} timezone="America/New_York" now={new Date().toISOString()} /> : selection.kind === "location" ? (
        <ScheduleForLocation current={current} locationId={selection.location.locationId} locationName={selection.location.name} />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}

async function ScheduleForLocation({current,locationId,locationName}:{readonly current:BusinessShellState["current"];readonly locationId:string;readonly locationName:string}) {
  const about=await readAuthorizedLocationAbout(policyPool(),{tenantId:current.policy.tenantId as string,
    actorUserId:current.session.user.id,locationId,
    ...(current.policy.supportGrantId===undefined?{}:{supportGrantId:current.policy.supportGrantId})});
  const allowed=(action:"view"|"create"|"edit"|"cancel"|"approve",fields:readonly string[]= ["schedule"],delegation=false)=>current.policy.support===undefined
    ? current.policy.grants.some(grant=>grant.feature==="schedules"&&(grant.locationId===null||grant.locationId===locationId)
      && grant.actions.includes(action)&&(grant.fields.includes("*")||fields.every(field=>grant.fields.includes(field)))
      && (!delegation||grant.canDelegate))
    : (action === "view" || current.policy.support.mode === "FULL")
      && current.policy.support.locations.includes(locationId)&&current.policy.support.recordTypes.includes("scheduling")
      && current.policy.support.publicActions.includes(action)
      && (current.policy.support.publicFields.includes("*")||fields.every(field=>current.policy.support?.publicFields.includes(field)));
  const canViewLocation=allowed("view");
  return <ScheduleClient key={locationId} locationId={locationId} locationName={locationName}
    timezone={about?.timezone??"UTC"} canViewLocation={canViewLocation}
    canBuildSchedule={allowed("create")} canPublishSchedule={allowed("approve")}
    canOverrideAssignment={allowed("edit")} canGrantCoverage={allowed("approve",["operations.*"],true)}
    canViewCoverage={allowed("view",["schedule"],true)} canRevokeCoverage={allowed("cancel")}/>;
}
