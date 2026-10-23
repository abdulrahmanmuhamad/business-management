import { BusinessShell, RequireLocation } from "../business-shell";
import { PayClient } from "./pay-client";

interface PayPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function PayPage({ searchParams }: PayPageProps) {
  return (
    <BusinessShell active="pay" searchParams={searchParams}>
      {({ current, role, selection }) => selection.kind === "location" ? (
        <PayClient key={selection.location.locationId} locationId={selection.location.locationId} locationName={selection.location.name} role={role} />
      ) : selection.kind === "none" && role !== "support" ? (
        <PayClient key={`${current.session.user.id}:${current.policy.tenantId}:${current.session.session.id}:personal`} locationId="" locationName="Personal pay" role={role} personalOnly />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}
