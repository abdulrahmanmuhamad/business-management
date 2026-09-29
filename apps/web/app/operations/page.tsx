import { BusinessShell, RequireLocation } from "../business-shell";
import { OperationsClient } from "./operations-client";

interface OperationsPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function OperationsPage({ searchParams }: OperationsPageProps) {
  return (
    <BusinessShell active="operations" searchParams={searchParams}>
      {({ selection, current }) => {
        if (selection.kind !== "location") {
          return <RequireLocation selection={selection} />;
        }
        const operationsGrants = current.policy.grants.filter((grant) => grant.feature === "operations"
          && (grant.locationId === null || grant.locationId === selection.location.locationId));
        const supportOperations = current.policy.support !== undefined
          && current.policy.support.locations.includes(selection.location.locationId)
          && current.policy.support.recordTypes.includes("operations");
        const operationsActions = current.policy.support === undefined
          ? operationsGrants.flatMap((grant) => grant.actions)
          : supportOperations ? current.policy.support.publicActions : [];
        const canUsePayroll = current.policy.support === undefined
          ? operationsGrants.some((grant) => grant.fields.includes("*")
            || (grant.fields.includes("operations.*") && grant.fields.includes("payroll")))
          : supportOperations && (current.policy.support.publicFields.includes("*")
            || (current.policy.support.publicFields.includes("operations.*")
              && current.policy.support.publicFields.includes("payroll")));
        const canViewEvidence = current.policy.membership?.role === "primary_owner"
          || current.policy.membership?.role === "partner"
          || current.policy.grants.some((grant) => grant.feature === "evidence"
            && (grant.locationId === null || grant.locationId === selection.location.locationId)
            && grant.actions.includes("view"));
        return (
          <OperationsClient
            key={selection.location.locationId}
            locationId={selection.location.locationId}
            locationName={selection.location.name}
            canCreate={operationsActions.includes("create")}
            canEdit={operationsActions.includes("edit")}
            canCancel={operationsActions.includes("cancel")}
            canViewEvidence={canViewEvidence}
            canUsePayroll={canUsePayroll}
          />
        );
      }}
    </BusinessShell>
  );
}
