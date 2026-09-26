import { BusinessShell, RequireLocation } from "../business-shell";
import { WorkforceClient } from "./workforce-client";

interface WorkforcePageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function WorkforcePage({ searchParams }: WorkforcePageProps) {
  return (
    <BusinessShell active="workforce" searchParams={searchParams}>
      {({ selection,role }) => selection.kind === "location" ? (
        <WorkforceClient key={selection.location.locationId} locationId={selection.location.locationId} locationName={selection.location.name} role={role} />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}
