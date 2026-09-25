import { BusinessShell, RequireLocation } from "../business-shell";
import { OperationsClient } from "./operations-client";

interface OperationsPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function OperationsPage({ searchParams }: OperationsPageProps) {
  return (
    <BusinessShell active="operations" searchParams={searchParams}>
      {({ selection }) => selection.kind === "location" ? (
        <OperationsClient key={selection.location.locationId} locationId={selection.location.locationId} locationName={selection.location.name} />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}
