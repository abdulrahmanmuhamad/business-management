import { describe, expect, it } from "vitest";
import { resolveReportAssignment } from "../../apps/web/app/pos/pos-client";
import { pageTitle, workspaceLabel } from "../../apps/web/lib/page-titles";
import { authorizedNavigation } from "../../apps/web/lib/shell-capabilities";
import { shellNavigation } from "../../apps/web/lib/ui-shell";

const shift = (id: string, date: string, start: string, end: string) => ({ id, local_date: date, starts_at: start, ends_at: end, grace_before_minutes: 0, grace_after_minutes: 0 });
const view = { locationId: "a", feature: "operations" as const, actions: ["view" as const], fields: ["operations.*"], canDelegate: false };

describe("Design PR105: report duty comes from the schedule, never from a choice", () => {
  const now = Date.parse("2026-11-09T15:00:00Z");
  it("uses the one own shift with the duty on the chosen day", () => {
    expect(resolveReportAssignment([shift("m", "2026-11-09", "2026-11-09T11:00:00Z", "2026-11-09T23:00:00Z")], "2026-11-09", now)).toBe("m");
  });
  it("uses the shift in progress when two shifts share the day", () => {
    expect(resolveReportAssignment([shift("m", "2026-11-09", "2026-11-09T11:00:00Z", "2026-11-09T16:00:00Z"),
      shift("e", "2026-11-09", "2026-11-09T18:00:00Z", "2026-11-09T23:00:00Z")], "2026-11-09", now)).toBe("m");
  });
  it("does not guess when no single shift applies", () => {
    expect(resolveReportAssignment([], "2026-11-09", now)).toBeNull();
    expect(resolveReportAssignment([shift("a", "2026-11-09", "2026-11-09T01:00:00Z", "2026-11-09T05:00:00Z"),
      shift("b", "2026-11-09", "2026-11-09T18:00:00Z", "2026-11-09T23:00:00Z")], "2026-11-09", now)).toBeNull();
    expect(resolveReportAssignment([shift("old", "2026-11-01", "2026-11-01T11:00:00Z", "2026-11-01T23:00:00Z")], "2026-11-09", now)).toBeNull();
  });
});

describe("Design PR105: navigation", () => {
  it("puts PNC reports directly after POS reports for managers, owners and partners", () => {
    for (const role of ["manager", "primary_owner", "partner"] as const) {
      const labels = shellNavigation(role, "a").map(item => item.label);
      expect(labels[labels.indexOf("POS reports") + 1]).toBe("PNC reports");
    }
  });
  it("shows employees a report page only when their published shifts carry that duty", () => {
    const ids = (duties: { pos: boolean; pnc: boolean }) => authorizedNavigation(shellNavigation("employee", "a"), "employee", { grants: [view] }, ["a"], duties).map(item => item.id);
    expect(ids({ pos: true, pnc: true })).toEqual(expect.arrayContaining(["pos", "pnc"]));
    expect(ids({ pos: true, pnc: false })).not.toContain("pnc");
    expect(ids({ pos: false, pnc: false })).not.toContain("pos");
    expect(ids({ pos: false, pnc: false })).not.toContain("vendors");
  });
  it("names every page for the Back link and breadcrumb", () => {
    expect(pageTitle("/", "", "employee")).toBe("My day");
    expect(pageTitle("/operations", "module=pnc", "manager")).toBe("PNC reports");
    expect(pageTitle("/operations", "", "employee")).toBe("Transactions");
    expect(pageTitle("/administration", "view=people", "primary_owner")).toBe("People & access");
    expect(pageTitle("/account/security", "", "employee")).toBe("My account");
    expect(workspaceLabel("manager")).toBe("Location manager workspace");
  });
});
