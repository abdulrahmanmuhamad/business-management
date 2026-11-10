import { getMyReportDuty } from "@bm/database";
import { authorize } from "@bm/domain";
import { policyPool } from "./server-context";
import { evidenceLocationActionAllowed } from "./evidence-security";
import type { PosCapabilities } from "../app/pos/pos-client";

export interface ReportDuty { readonly pos_report: boolean; readonly pnc_report: boolean }

/** What the signed-in employee may upload right now. Undefined for everyone else. */
export async function loadReportDuty(
  current: { readonly session: { readonly session: { readonly id: string } };
    readonly policy: Parameters<typeof evidenceLocationActionAllowed>[0] },
  locationId: string
): Promise<ReportDuty | undefined> {
  if (current.policy.membership?.role !== "employee" || current.policy.support !== undefined) return undefined;
  return getMyReportDuty(policyPool(), { sessionId: current.session.session.id, locationId })
    .catch(() => ({ pos_report: false, pnc_report: false }));
}

export function posCapabilities(policy: Parameters<typeof evidenceLocationActionAllowed>[0], locationId: string,
  duty?: ReportDuty): PosCapabilities {
  const subject = { grants: policy.grants, ...(policy.support === undefined ? {} : { support: policy.support }) };
  const operations = (action: "view" | "create" | "edit" | "approve") => authorize(subject,
    { locationId, feature: "operations", action, fields: ["operations.*"], mutation: action !== "view" }).allowed;
  // An employee uploads only while on a shift that carries the report duty; everyone else
  // keeps the evidence permission they already had.
  const employee = policy.membership?.role === "employee" && policy.support === undefined;
  const evidence = employee ? duty?.pos_report === true : evidenceLocationActionAllowed(policy, locationId, "create");
  const pncEvidence = employee ? duty?.pnc_report === true : evidence;
  const sales = authorize(subject, { locationId, feature: "sales_categories", action: "create",
    fields: ["operations.*"], mutation: true }).allowed;
  return { canUploadEvidence: evidence, canUploadPnc: pncEvidence && (operations("create") || operations("approve")), canSubmitResponsible: evidence && operations("create"),
    canOverrideReport: evidence && operations("approve"), canReplaceReport: evidence && (operations("edit") || employee),
    // Employees on duty get the one-step flow: upload, wait for the file check, submit, replacing the current report.
    canQuickSubmit: employee && evidence && operations("create"),
    canDiscoverReports: operations("view"), canRecordSales: operations("create") && sales,
    canDiscoverCategories: operations("view") && sales, employee,
    canViewFiles: evidenceLocationActionAllowed(policy, locationId, "view") };
}
