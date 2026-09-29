import { describe, expect, it } from "vitest";
import { canManageEnrollment } from "../../apps/web/lib/enrollment-authority";
import { enrollmentNetworkKey, type AuthRuntimeEnvironment } from "../../apps/web/lib/auth-environment";
import { executeOtpPublicEnvelope } from "../../apps/web/lib/otp-envelope";

const basePolicy = {
  userId: "10000000-0000-4000-8000-000000000001", platformAdministrator: false, pending: false,
  tenantId: "10000000-0000-4000-8000-000000000002", locations: [], supportGrantId: undefined,
  extensionPoints: { scheduleWindow: "not_evaluated", temporaryAssignment: "not_evaluated",
    recordOwnership: "not_evaluated", correctionDeadline: "not_evaluated" }
} as const;

describe("controlled enrollment remediation", () => {
  it.each([
    ["unknown", false, "none"], ["invited", true, "success"], ["first owner", true, "timeout"],
    ["registered", true, "network"], ["provider malformed 200", true, "malformed"],
    ["provider 429", true, "429"], ["provider 500", true, "500"]
  ])("keeps %s in the same controlled OTP envelope", async (_name, eligible, delivery) => {
    let now = 100; let waited = -1; let calls = 0; let eligibilityBudget = 0; let providerBudget = 0;
    const response = await executeOtpPublicEnvelope({
      timing: { now: () => now, durationMilliseconds: 5_250, cleanupMarginMilliseconds: 50,
        wait: async (milliseconds) => { waited = milliseconds; now += milliseconds; } },
      eligible: async (budget) => { eligibilityBudget = budget; return eligible as boolean; },
      deliver: async (budget) => { providerBudget = budget; calls += 1; now += 137; if (delivery !== "success") throw new Error(String(delivery)); }
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(now).toBe(5_350);
    expect(waited).toBe(eligible ? 5_113 : 5_250);
    expect(eligibilityBudget).toBe(5_200);
    expect(providerBudget).toBe(eligible ? 5_200 : 0);
    expect(calls).toBe(eligible ? 1 : 0);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("pragma")).toBe("no-cache");
  });

  it.each([
    ["fast provider", 0, 10, 5_200],
    ["300ms eligibility", 300, 4_900, 4_900],
    ["eligibility statement timeout", 5_200, 0, 0],
    ["complete provider allowance", 0, 5_200, 5_200],
    ["provider abort settlement", 0, 5_220, 5_200]
  ])("keeps the %s case inside the absolute deadline", async (_name, eligibilityTime, deliveryTime, expectedProviderBudget) => {
    let now = 1_000; let calls = 0;
    const response = await executeOtpPublicEnvelope({
      timing: { now: () => now, durationMilliseconds: 5_250, cleanupMarginMilliseconds: 50,
        wait: async (milliseconds) => { now += milliseconds; } },
      eligible: async (budget) => { now += Math.min(eligibilityTime as number, budget); return eligibilityTime < budget; },
      deliver: async (budget) => { calls += 1; expect(budget).toBe(expectedProviderBudget); now += deliveryTime as number; }
    });
    expect(response.status).toBe(200);
    expect(now - 1_000).toBe(5_250);
    expect(now - 1_000).toBeLessThanOrEqual(5_275);
    expect(calls).toBe(expectedProviderBudget === 0 ? 0 : 1);
  });

  it("uses exact fields and scope for both owner and delegated authority", () => {
    const membership = { tenantId: basePolicy.tenantId, membershipId: "m", role: "manager" as const, protectedPrimary: false };
    const grant = { feature: "memberships" as const, actions: ["manage_assignments" as const], fields: ["enrollment_invitation"], locationId: null, canDelegate: false };
    expect(canManageEnrollment({ ...basePolicy, membership: { ...membership, role: "primary_owner", protectedPrimary: true }, grants: [] })).toBe(true);
    expect(canManageEnrollment({ ...basePolicy, membership, grants: [grant] })).toBe(true);
    expect(canManageEnrollment({ ...basePolicy, membership, grants: [{ ...grant, fields: ["email"] }] })).toBe(false);
    expect(canManageEnrollment({ ...basePolicy, membership, grants: [{ ...grant, locationId: "location" }] })).toBe(false);
    expect(canManageEnrollment({ ...basePolicy, membership, grants: [] })).toBe(false);
  });

  it("ignores spoofed forwarding headers unless trusted proxy configuration is active", () => {
    const environment = { trustedProxyCidrs: [] } as unknown as AuthRuntimeEnvironment;
    expect(enrollmentNetworkKey(new Request("http://localhost", { headers: { "x-forwarded-for": "203.0.113.9" } }), environment))
      .toBe("shared-untrusted-network");
  });
});
