import { BusinessShell, RequireLocation } from "../business-shell";
import { AdministrationClient } from "./administration-client";

interface AdministrationPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function AdministrationPage({ searchParams }: AdministrationPageProps) {
  return (
    <BusinessShell active="administration" searchParams={searchParams}>
      {({ selection }) => selection.kind === "location" ? (
        <AdministrationClient key={selection.location.locationId} locationId={selection.location.locationId} locationName={selection.location.name} />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}
