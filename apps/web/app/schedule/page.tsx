import { readAuthorizedLocationAbout } from "@bm/database";
import { BusinessShell, RequireLocation, type BusinessShellState } from "../business-shell";
import { ScheduleClient } from "./schedule-client";
import { policyPool } from "../../lib/server-context";
import { EmployeeSchedule } from '../employee-schedule';
import { GuestShifts } from "./guest-shifts";
import { calendarDate } from "../../lib/calendar-date";

interface SchedulePageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[]; readonly date?: string; readonly builder?: string; readonly tab?: string }>;
}

export default async function SchedulePage({ searchParams }: SchedulePageProps) {
  const query = await searchParams;
  const date = calendarDate(query.date);
  return (
    <BusinessShell active="schedule" searchParams={searchParams}>
      {({ selection,current,role }) => role === 'employee' ? <EmployeeSchedule key={`${current.session.user.id}:${current.policy.tenantId}:${date}`} preferredLocationId={selection.value} timezone="America/New_York" now={new Date().toISOString()} initialDate={date} /> : selection.kind === "location" ? (
        <ScheduleForLocation initialTab={query.tab === 'coverage' || query.tab === 'setup' ? query.tab : 'calendar'} showLegacyBuilder={query.builder === "legacy"} initialDate={date} current={current} locationId={selection.location.locationId} locationName={selection.location.name} />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}

async function ScheduleForLocation({current,locationId,locationName,initialDate,showLegacyBuilder,initialTab}:{readonly initialTab:'calendar'|'coverage'|'setup';readonly showLegacyBuilder:boolean;readonly current:BusinessShellState["current"];readonly locationId:string;readonly locationName:string;readonly initialDate:string}) {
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
  const manager=['manager', 'primary_owner', 'partner'].includes(current.policy.membership?.role ?? '')&&current.policy.support===undefined;
  return <>{!manager&&<GuestShifts locationId={locationId} timezone={about?.timezone??"UTC"} manage={false} />}<ScheduleClient initialTab={initialTab} showLegacyBuilder={showLegacyBuilder} initialDate={initialDate} key={`${locationId}:${JSON.stringify(current.policy.grants.filter(grant => grant.locationId === null || grant.locationId === locationId))}`} locationId={locationId} locationName={locationName}
    managerPresentation={['manager', 'primary_owner', 'partner'].includes(current.policy.membership?.role ?? '')}
    canCleanSchedule={!current.policy.support && (current.policy.membership?.storePartner === true || ['primary_owner', 'partner'].includes(current.policy.membership?.role ?? ''))}
    timezone={about?.timezone??"UTC"} canViewLocation={canViewLocation}
    canBuildSchedule={allowed("create")} canPublishSchedule={allowed("approve")}
    canOverrideAssignment={allowed("edit")} canGrantCoverage={allowed("approve",["operations.*"],true)}
    canViewCoverage={allowed("view",["schedule"],true)} canRevokeCoverage={allowed("cancel")}/></>;
}
