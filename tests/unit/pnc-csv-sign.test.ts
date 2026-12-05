import { describe, expect, it } from "vitest";
import { pncMonthCsv, type PncMonthData } from "../../apps/web/app/operations/pnc-days";

// FX-11 / UX-09: the PNC export states the same sign as the server (migration 180) and the scope rule:
// difference = receipt total − recorded PNC Safe drops.
describe("PNC month export", () => {
  it("labels the difference as receipt − drops and agrees with the numbers", () => {
    const data = { month: "2026-12", today: "2026-12-05", manage: true, owner: true, can_upload: true, setup: true, cutoff: "22:00:00", waiting: [], mine: [],
      days: [{ date: "2026-12-04", drops_cents: 165000, drop_count: 2, receipt: { id: "r", total_cents: 170000, report_number: "D1", typed: false }, difference_cents: 5000, reason: null, status: "difference" as const }] } satisfies PncMonthData;
    const [header, row] = pncMonthCsv(data).split("\n");
    expect(header).toContain("Difference (receipt − drops)");
    expect(header).not.toContain("drops - receipt");
    expect(row).toContain("1700.00,1650.00,50.00");
  });
});
