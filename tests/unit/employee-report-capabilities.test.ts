import { describe, expect, it } from "vitest";
import { posCapabilities } from "../../apps/web/lib/pos-capabilities";

const location = "00000000-0000-4000-8000-000000000001";
const ops = (actions: readonly string[]) => ({
  id: "g", locationId: location, feature: "operations", actions, fields: ["operations.*"], canDelegate: false,
  startsAt: "2020-01-01T00:00:00Z", endsAt: null, source: "owner_delegation"
});
const employee = (grants: readonly unknown[]) => ({
  tenantId: "t", membership: { membershipId: "m", role: "employee" }, grants
}) as unknown as Parameters<typeof posCapabilities>[0];

describe("employee report upload capabilities (Phase 2a)", () => {
  it("shows POS upload only while the employee's shift carries the POS duty", () => {
    const policy = employee([ops(["view", "create"])]);
    expect(posCapabilities(policy, location).canUploadEvidence).toBe(false);
    expect(posCapabilities(policy, location, { pos_report: false, pnc_report: true }).canUploadEvidence).toBe(false);
    expect(posCapabilities(policy, location, { pos_report: true, pnc_report: false }).canUploadEvidence).toBe(true);
    expect(posCapabilities(policy, location, { pos_report: true, pnc_report: false }).canSubmitResponsible).toBe(true);
  });

  it("shows PNC upload only while the employee's shift carries the PNC duty", () => {
    const policy = employee([ops(["view", "create"])]);
    expect(posCapabilities(policy, location).canUploadPnc).toBe(false);
    expect(posCapabilities(policy, location, { pos_report: true, pnc_report: false }).canUploadPnc).toBe(false);
    expect(posCapabilities(policy, location, { pos_report: false, pnc_report: true }).canUploadPnc).toBe(true);
  });

  it("never lets an employee override a report, but lets one on duty replace the current report", () => {
    const capabilities = posCapabilities(employee([ops(["view", "create"])]), location, { pos_report: true, pnc_report: true });
    expect(capabilities.canOverrideReport).toBe(false);
    expect(capabilities.canReplaceReport).toBe(true);
    expect(capabilities.canQuickSubmit).toBe(true);
  });

  it("gives an employee off duty neither the one-step flow nor replacement", () => {
    const capabilities = posCapabilities(employee([ops(["view", "create"])]), location, { pos_report: false, pnc_report: false });
    expect(capabilities.canReplaceReport).toBe(false);
    expect(capabilities.canQuickSubmit).toBe(false);
  });

  it("needs the Operations permission as well as the duty", () => {
    const capabilities = posCapabilities(employee([ops(["view"])]), location, { pos_report: true, pnc_report: true });
    expect(capabilities.canSubmitResponsible).toBe(false);
    expect(capabilities.canUploadPnc).toBe(false);
  });
});
