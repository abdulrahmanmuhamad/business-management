import { readAuthorizedLocationAbout } from "@bm/database";
import { BusinessShell, RequireLocation, type BusinessShellState } from "../business-shell";
import { ScheduleClient } from "./schedule-client";
import { policyPool } from "../../lib/server-context";

interface SchedulePageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function SchedulePage({ searchParams }: SchedulePageProps) {
  return (
    <BusinessShell active="schedule" searchParams={searchParams}>
      {({ selection,current }) => selection.kind === "location" ? (
        <ScheduleForLocation current={current} locationId={selection.location.locationId} locationName={selection.location.name} />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}

async function ScheduleForLocation({current,locationId,locationName}:{readonly current:BusinessShellState["current"];readonly locationId:string;readonly locationName:string}) {
  const about=await readAuthorizedLocationAbout(policyPool(),{tenantId:current.policy.tenantId as string,
    actorUserId:current.session.user.id,locationId,
    ...(current.policy.supportGrantId===undefined?{}:{supportGrantId:current.policy.supportGrantId})});
  const canViewLocation=current.policy.support===undefined
    ? current.policy.grants.some(grant=>grant.feature==="schedules"&&(grant.locationId===null||grant.locationId===locationId)
      && grant.actions.includes("view")&&(grant.fields.includes("*")||grant.fields.includes("schedule")))
    : current.policy.support.locations.includes(locationId)&&current.policy.support.recordTypes.includes("scheduling")
      && current.policy.support.publicActions.includes("view");
  const canManage=current.policy.support===undefined
    ? current.policy.grants.some(grant=>grant.feature==="schedules"&&(grant.locationId===null||grant.locationId===locationId)
      && ["view","create","edit","cancel","approve"].every(action=>grant.actions.includes(action as never))
      && (grant.fields.includes("*")||grant.fields.includes("schedule")))
    : current.policy.support.locations.includes(locationId)&&current.policy.support.recordTypes.includes("scheduling")
      && ["view","create","edit","cancel","approve"].every(action=>current.policy.support?.publicActions.includes(action as never));
  return <ScheduleClient key={locationId} locationId={locationId} locationName={locationName}
    timezone={about?.timezone??"UTC"} canViewLocation={canViewLocation} canManage={canManage}/>;
}
