import { BusinessShell, RequireLocation } from "../business-shell";
import { ScheduleClient } from "./schedule-client";

interface SchedulePageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function SchedulePage({ searchParams }: SchedulePageProps) {
  return (
    <BusinessShell active="schedule" searchParams={searchParams}>
      {({ selection }) => selection.kind === "location" ? (
        <ScheduleClient key={selection.location.locationId} locationId={selection.location.locationId} locationName={selection.location.name} />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}
