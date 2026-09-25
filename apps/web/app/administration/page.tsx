import { BusinessShell, RequireLocation } from "../business-shell";
import { AdministrationClient } from "./administration-client";

interface AdministrationPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function AdministrationPage({ searchParams }: AdministrationPageProps) {
  return (
    <BusinessShell active="administration" searchParams={searchParams}>
      {({ selection,role }) => selection.kind === "location" && (role === "primary_owner" || role === "partner") ? (
        <AdministrationClient key={selection.location.locationId} locationId={selection.location.locationId} locationName={selection.location.name} />
      ) : selection.kind !== "location" ? <RequireLocation selection={selection} /> : (
        <section className="module-hero module-hero--warning">
          <p className="module-eyebrow">Administration unavailable</p>
          <h1>Owner authority required</h1>
          <p>Membership, delegated permission, and support-grant controls are not available to this account.</p>
        </section>
      )}
    </BusinessShell>
  );
}
