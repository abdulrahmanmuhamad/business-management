import { BusinessShell, RequireLocation } from "../business-shell";
import { PosClient } from "./pos-client";

interface PosPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function PosPage({ searchParams }: PosPageProps) {
  return (
    <BusinessShell active="pos" searchParams={searchParams}>
      {({ selection }) => selection.kind === "location" ? (
        <PosClient locationId={selection.location.locationId} locationName={selection.location.name} />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}
