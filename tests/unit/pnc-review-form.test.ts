import { describe, expect, it } from "vitest";
import { readPncReview, replaceableReports, storeTimeInput } from "../../apps/web/lib/pnc-review-form";

describe("PNC review form (Phase 4 step 5a)", () => {
  it("turns store-time inputs into UTC and dollars into cents", () => {
    expect(readPncReview({ start: "2026-10-13T22:00", end: "2026-10-14T22:00", total: "$1,650.25", page: "1" }, "America/New_York"))
      .toEqual({ ok: true, startsAt: "2026-10-14T02:00:00.000Z", endsAt: "2026-10-15T02:00:00.000Z", totalMinorUnits: "165025", page: 1 });
    expect(storeTimeInput("2026-10-14T02:00:00.000Z", "America/New_York")).toBe("2026-10-13T22:00");
  });

  it("leaves unread values empty", () => {
    expect(readPncReview({ start: "", end: "", total: "", page: "1" }, "UTC")).toEqual({ ok: true, startsAt: null, endsAt: null, totalMinorUnits: null, page: 1 });
  });

  it("puts each problem beside its field", () => {
    const result = readPncReview({ start: "2026-10-14T22:00", end: "2026-10-13T22:00", total: "12.345", page: "0" }, "UTC");
    expect(result).toEqual({ ok: false, errors: { end: "The report end must be after its start.", total: "Enter the total in dollars, like 1,250.00.", page: "Enter the page number, 1 or more." } });
    const gap = readPncReview({ start: "2026-03-08T02:30", end: "", total: "", page: "1" }, "America/New_York");
    expect(gap.ok === false && gap.errors.start).toMatch(/does not exist/u);
  });

  it("offers only posted reports that have not been replaced", () => {
    const items = [
      { id: "a", status: "posted", matched_report_id: "r1" },
      { id: "b", status: "posted", matched_report_id: "r2", replaces_report_id: "r1" },
      { id: "c", status: "needs_attention", matched_report_id: null, replaces_report_id: "r2" },
      { id: "d", status: "posted", matched_report_id: "r3" }
    ];
    expect(replaceableReports(items).map((item) => item.matched_report_id)).toEqual(["r2", "r3"]);
  });
});
