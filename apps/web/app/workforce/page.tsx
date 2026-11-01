import { readAuthorizedLocationAbout } from "@bm/database";
import { policyPool } from "../../lib/server-context";
import { BusinessShell, RequireLocation, type BusinessShellState } from "../business-shell";
import { WorkforceClient } from "./workforce-client";
import { workforceCapabilities } from "../../lib/workforce-capabilities";
import { PersonalHours } from './personal-hours';

interface WorkforcePageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[]; readonly date?: string }>;
}

export default async function WorkforcePage({ searchParams }: WorkforcePageProps) {
  const query = await searchParams;
  const date = typeof query.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(query.date) && Number.isFinite(Date.parse(`${query.date}T00:00:00Z`)) && new Date(`${query.date}T00:00:00Z`).toISOString().slice(0,10) === query.date ? query.date : "";
  return (
    <BusinessShell active="workforce" searchParams={searchParams}>
      {({ selection,current,role }) => selection.kind === 'none' && role === 'employee' ? <PersonalHours key={`${current.session.user.id}:${current.policy.tenantId}`} /> : selection.kind === "location" ? (
        <WorkforceForLocation initialDate={date} current={current} locationId={selection.location.locationId}
          locationName={selection.location.name} />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}

async function WorkforceForLocation({ current, locationId, locationName, initialDate }: {
  readonly current: BusinessShellState["current"];
  readonly locationId: string;
  readonly locationName: string;
  readonly initialDate: string;
}) {
  const about = await readAuthorizedLocationAbout(policyPool(), {
    tenantId: current.policy.tenantId as string,
    actorUserId: current.session.user.id,
    locationId,
    ...(current.policy.supportGrantId === undefined ? {} : { supportGrantId: current.policy.supportGrantId })
  });
  return <WorkforceClient initialDate={initialDate} key={`${locationId}:${JSON.stringify(current.policy.grants.filter(grant => grant.locationId === null || grant.locationId === locationId))}`} locationId={locationId} locationName={locationName}
    timezone={about?.timezone ?? "UTC"}
    personal={current.policy.membership?.role === 'employee'}
    teamOnly={['manager', 'primary_owner', 'partner'].includes(current.policy.membership?.role ?? '')}
    capabilities={workforceCapabilities(current.policy, locationId)} />;
}
