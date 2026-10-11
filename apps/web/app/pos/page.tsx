import { authorize } from "@bm/domain";
import { BusinessShell, RequireLocation } from "../business-shell";
import { evidenceLocationActionAllowed } from "../../lib/evidence-security";
import { PosClient, type PosCapabilities } from "./pos-client";

interface PosPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function PosPage({ searchParams }: PosPageProps) {
  return (
    <BusinessShell active="pos" searchParams={searchParams}>
      {({ selection,current }) => selection.kind === "location" ? (
        <PosClient key={selection.location.locationId} locationId={selection.location.locationId} locationName={selection.location.name}
          capabilities={posCapabilities(current.policy, selection.location.locationId)} />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}

function posCapabilities(policy: Parameters<typeof evidenceLocationActionAllowed>[0], locationId: string): PosCapabilities {
  const subject = { grants: policy.grants, ...(policy.support === undefined ? {} : { support: policy.support }) };
  const operations = (action: "view" | "create" | "edit" | "approve") => authorize(subject,
    { locationId, feature: "operations", action, fields: ["operations.*"], mutation: action !== "view" }).allowed;
  const evidence = evidenceLocationActionAllowed(policy, locationId, "create");
  const salesAuthority = authorize(subject, { locationId, feature: "sales_categories", action: "create",
    fields: ["operations.*"], mutation: true }).allowed;
  return {
    canUploadEvidence: evidence,
    canSubmitResponsible: evidence && operations("create"),
    canOverrideReport: evidence && operations("approve"),
    canReplaceReport: evidence && operations("edit"),
    canDiscoverReports: operations("view"),
    canRecordSales: operations("create") && salesAuthority,
    canDiscoverCategories: operations("view") && salesAuthority
  };
}
