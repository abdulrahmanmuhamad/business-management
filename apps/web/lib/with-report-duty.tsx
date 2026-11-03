import type { ReactNode } from "react";
import { loadReportDuty, type ReportDuty } from "./pos-capabilities";

type Current = Parameters<typeof loadReportDuty>[0];

/** Server component: gives the render function the signed-in employee's live report duties. */
export async function WithReportDuty({ current, locationId, children }: {
  readonly current: Current; readonly locationId: string;
  readonly children: (duty: ReportDuty | undefined) => ReactNode;
}) {
  return <>{children(await loadReportDuty(current, locationId))}</>;
}
