import { authorize } from "@bm/domain";
import { evidenceLocationActionAllowed } from "./evidence-security";
import type { PosCapabilities } from "../app/pos/pos-client";

export function posCapabilities(policy: Parameters<typeof evidenceLocationActionAllowed>[0], locationId: string): PosCapabilities {
  const subject = { grants: policy.grants, ...(policy.support === undefined ? {} : { support: policy.support }) };
  const operations = (action: "view" | "create" | "edit" | "approve") => authorize(subject,
    { locationId, feature: "operations", action, fields: ["operations.*"], mutation: action !== "view" }).allowed;
  const evidence = evidenceLocationActionAllowed(policy, locationId, "create");
  const sales = authorize(subject, { locationId, feature: "sales_categories", action: "create",
    fields: ["operations.*"], mutation: true }).allowed;
  return { canUploadEvidence: evidence, canSubmitResponsible: evidence && operations("create"),
    canOverrideReport: evidence && operations("approve"), canReplaceReport: evidence && operations("edit"),
    canDiscoverReports: operations("view"), canRecordSales: operations("create") && sales,
    canDiscoverCategories: operations("view") && sales };
}
