import { getMyReportDuty, posTillOn } from "@bm/database";
import { cache } from "react";
import { policyPool } from "./server-context";
import { listWorkforcePersonalSchedulePage } from "./workforce-access";

export interface EmployeeReportDuties { readonly pos: boolean; readonly pnc: boolean }

/**
 * Whether the signed-in employee's own published shifts at these locations carry the POS or PNC report duty
 * (a shift in progress, upcoming, or ended within the last day and a half), or POS till is on at one of them (every
 * employee there sends the tills of their shift; owner, 18 Nov 2026). Presentation only: it decides
 * whether the report pages appear in the employee's menu and Home. Uploading is still authorized by the server.
 */
export async function employeeReportDuties(sessionId: string, locationIds: readonly string[]): Promise<EmployeeReportDuties> {
  return dutiesOnce(sessionId, locationIds.join(","));
}

// The menu and Home ask the same question while drawing one page; read it once per page (PR 5).
const dutiesOnce = cache(async (sessionId: string, joined: string): Promise<EmployeeReportDuties> => readDuties(sessionId, joined === "" ? [] : joined.split(",")));

async function readDuties(sessionId: string, locationIds: readonly string[]): Promise<EmployeeReportDuties> {
  const none = { pos: false, pnc: false };
  if (locationIds.length === 0) return none;
  try {
    const live = await Promise.all(locationIds.slice(0, 3).map((locationId) =>
      getMyReportDuty(policyPool(), { sessionId, locationId }).catch(() => ({ pos_report: false, pnc_report: false }))));
    let pos = live.some((duty) => duty.pos_report), pnc = live.some((duty) => duty.pnc_report);
    if (!pos) pos = (await Promise.all(locationIds.slice(0, 3).map((locationId) => posTillOn(policyPool(), { sessionId, locationId }).catch(() => false)))).some(Boolean);
    if (pos && pnc) return { pos, pnc };
    const page = await listWorkforcePersonalSchedulePage(policyPool(), { sessionId, limit: 100 });
    const since = Date.now() - 36 * 3600_000;
    for (const shift of page?.items ?? []) {
      if (shift.state !== "published" || !locationIds.includes(shift.locationId) || Date.parse(shift.resolvedEndAt) < since) continue;
      if (shift.responsibilities.includes("pos_report")) pos = true;
      if (shift.responsibilities.includes("pnc_report")) pnc = true;
    }
    return { pos, pnc };
  } catch { return none; }
}
