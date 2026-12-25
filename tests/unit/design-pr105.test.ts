import { describe, expect, it } from "vitest";
import { pageTitle, workspaceLabel } from "../../apps/web/lib/page-titles";
import { authorizedNavigation } from "../../apps/web/lib/shell-capabilities";
import { shellNavigation } from "../../apps/web/lib/ui-shell";

const view = { locationId: "a", feature: "operations" as const, actions: ["view" as const], fields: ["operations.*"], canDelegate: false };

// The POS report duty is decided on the server from the schedule (migration 160, tests/integration/pos-day-reports.test.ts).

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
    expect(pageTitle("/messages", "", "employee")).toBe("Messages");
    expect(pageTitle("/messages", "view=private&id=00000000-0000-4000-8000-000000000101", "manager")).toBe("Private chat");
    expect(workspaceLabel("manager")).toBe("Location manager workspace");
  });
});
