import { describe, expect, it } from "vitest";
import { selectAuthoritativeBusinessDate } from "../../apps/web/lib/business-date";
import { hasBoundedManagerSetupAuthority, operationsAccessPreset } from "../../apps/web/lib/operations-admin";
import type { AuthenticatedPolicyContext } from "@bm/database";

const locationId = "00000000-0000-4000-8000-000000000101";

function managerPolicy(grants: AuthenticatedPolicyContext["grants"]): AuthenticatedPolicyContext {
  return {
    userId: "00000000-0000-4000-8000-000000000201",
    platformAdministrator: false,
    pending: false,
    tenantId: "00000000-0000-4000-8000-000000000301",
    membership: {
      tenantId: "00000000-0000-4000-8000-000000000301",
      membershipId: "00000000-0000-4000-8000-000000000401",
      role: "manager",
      protectedPrimary: false
    },
    locations: [{ locationId, name: "Eastern Store", role: "manager" }],
    grants,
    extensionPoints: {
      scheduleWindow: "not_evaluated",
      temporaryAssignment: "not_evaluated",
      recordOwnership: "not_evaluated",
      correctionDeadline: "not_evaluated"
    }
  };
}

describe("V1 Operations administration business-date selection", () => {
  it("prefers the authoritative location date during an Eastern-evening UTC rollover", () => {
    expect(selectAuthoritativeBusinessDate("2026-09-29", "2026-09-30")).toBe("2026-09-29");
  });

  it("uses the deterministic browser fallback only when the server projection is invalid", () => {
    expect(selectAuthoritativeBusinessDate("", "2026-09-30")).toBe("2026-09-30");
  });
});

describe("V1 Operations access presets", () => {
  it("keeps employee cancellation explicit and all authority exact-location", () => {
    const withoutCancel = operationsAccessPreset(locationId, "employee", false);
    expect(withoutCancel).toEqual([
      { locationId, feature: "operations", actions: ["view", "create", "edit"], fields: ["operations.*"], canDelegate: false },
      { locationId, feature: "schedules", actions: ["view", "create", "edit", "cancel"], fields: ["operations.*"], canDelegate: false }
    ]);
    expect(operationsAccessPreset(locationId, "employee", true)[0]?.actions).toContain("cancel");
  });

  it("requires both coherent bounded grants before a manager receives setup controls", () => {
    const preset = operationsAccessPreset(locationId, "manager", false);
    expect(hasBoundedManagerSetupAuthority(managerPolicy(preset), locationId)).toBe(true);
    expect(hasBoundedManagerSetupAuthority(managerPolicy(preset.slice(0, 1)), locationId)).toBe(false);
    expect(preset.find((grant) => grant.feature === "schedules")?.actions).toContain("approve");
    expect(preset.flatMap((grant) => grant.fields)).not.toContain("payroll");
    expect(preset.every((grant) => grant.locationId === locationId)).toBe(true);
  });
});
