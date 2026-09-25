import { BusinessShell, RequireLocation } from "../business-shell";
import { PayClient } from "./pay-client";

interface PayPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function PayPage({ searchParams }: PayPageProps) {
  return (
    <BusinessShell active="pay" searchParams={searchParams}>
      {({ selection }) => selection.kind === "location" ? (
        <PayClient locationId={selection.location.locationId} locationName={selection.location.name} />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}
