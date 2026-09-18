import { describe, expect, it } from "vitest";
import type { AuthenticatedPolicyContext } from "../../packages/database/src/index.js";
import {
  contentDisposition,
  evidenceIdempotencyKey,
  evidenceLocationActionAllowed,
  evidenceSensitivityAllowed,
  isEvidenceJsonRequest,
  readBoundedEvidenceJson
} from "../../apps/web/lib/evidence-security.js";

const locationA = "10000000-0000-4000-8000-000000000001";

function policy(
  role: "primary_owner" | "partner" | "manager" | "employee" | undefined,
  overrides: Partial<AuthenticatedPolicyContext> = {}
): AuthenticatedPolicyContext {
  return {
    userId: "10000000-0000-4000-8000-000000000002",
    platformAdministrator: false,
    pending: role === undefined,
    ...(role === undefined ? {} : {
      tenantId: "10000000-0000-4000-8000-000000000003",
      membership: {
        tenantId: "10000000-0000-4000-8000-000000000003",
        membershipId: "10000000-0000-4000-8000-000000000004",
        role,
        protectedPrimary: role === "primary_owner"
      }
    }),
    locations: role === undefined ? [] : [{ locationId: locationA, name: "Synthetic A", role }],
    grants: role === "primary_owner" || role === "partner" ? [{
      locationId: null,
      feature: "evidence",
      actions: ["view", "create"],
      fields: ["evidence"],
      canDelegate: true
    }] : [],
    extensionPoints: {
      scheduleWindow: "not_evaluated",
      temporaryAssignment: "not_evaluated",
      recordOwnership: "not_evaluated",
      correctionDeadline: "not_evaluated"
    },
    ...overrides
  };
}

describe("BM-008 evidence API security", () => {
  it("allows current owner/partner location authority and fails closed for missing manager/employee inputs", () => {
    expect(evidenceLocationActionAllowed(policy("primary_owner"), locationA, "create")).toBe(true);
    expect(evidenceLocationActionAllowed(policy("partner"), locationA, "view")).toBe(true);
    expect(evidenceLocationActionAllowed(policy("manager"), locationA, "view")).toBe(false);
    expect(evidenceLocationActionAllowed(policy("employee"), locationA, "create")).toBe(false);
    expect(evidenceLocationActionAllowed(policy(undefined, { platformAdministrator: true }), locationA, "view")).toBe(false);
  });

  it("accepts a manager only with an exact active evidence grant", () => {
    const manager = policy("manager", { grants: [{
      locationId: locationA,
      feature: "evidence",
      actions: ["view", "create"],
      fields: ["evidence"],
      canDelegate: false
    }] });
    expect(evidenceLocationActionAllowed(manager, locationA, "view")).toBe(true);
    expect(evidenceLocationActionAllowed(manager, locationA, "create")).toBe(true);
    expect(evidenceLocationActionAllowed(manager, "20000000-0000-4000-8000-000000000001", "view")).toBe(false);
  });

  it("requires exact support location, feature, action, field, and mode scope", () => {
    const support = policy(undefined, {
      platformAdministrator: true,
      tenantId: "10000000-0000-4000-8000-000000000003",
      supportGrantId: "10000000-0000-4000-8000-000000000005",
      support: {
        scopeContractVersion: 1,
        mode: "READ_ONLY",
        locations: [locationA],
        recordTypes: ["evidence"],
        publicActions: ["view", "create"],
        publicFields: ["evidence"]
      }
    });
    expect(evidenceLocationActionAllowed(support, locationA, "view")).toBe(true);
    expect(evidenceLocationActionAllowed(support, locationA, "create")).toBe(false);
    expect(evidenceLocationActionAllowed(support, "20000000-0000-4000-8000-000000000001", "view")).toBe(false);
  });

  it("denies unknown sensitivity and protects payroll/mixed originals", () => {
    expect(evidenceSensitivityAllowed(policy("employee"), locationA, "operational")).toBe(true);
    expect(evidenceSensitivityAllowed(policy("employee"), locationA, "unknown")).toBe(false);
    expect(evidenceSensitivityAllowed(policy("manager"), locationA, "mixed")).toBe(false);
    expect(evidenceSensitivityAllowed(policy("primary_owner"), locationA, "payroll")).toBe(true);
  });

  it("uses the frozen one-to-128 character idempotency envelope", () => {
    expect(evidenceIdempotencyKey(new Request("http://localhost", { headers: { "idempotency-key": "x" } }))).toBe("x");
    expect(evidenceIdempotencyKey(new Request("http://localhost", { headers: { "idempotency-key": "x".repeat(128) } }))).not.toBeNull();
    expect(evidenceIdempotencyKey(new Request("http://localhost", { headers: { "idempotency-key": "x".repeat(129) } }))).toBeNull();
    expect(evidenceIdempotencyKey(new Request("http://localhost"))).toBeNull();
  });

  it("accepts only bounded UTF-8 JSON metadata", async () => {
    const valid = new Request("http://localhost", {
      method: "POST", headers: { "content-type": "application/json; charset=UTF-8" }, body: "{\"ok\":true}"
    });
    expect(isEvidenceJsonRequest(valid)).toBe(true);
    await expect(readBoundedEvidenceJson(valid)).resolves.toEqual({ ok: true });
    const oversized = new Request("http://localhost", {
      method: "POST", headers: { "content-type": "application/json" }, body: `"${"x".repeat(8192)}"`
    });
    await expect(readBoundedEvidenceJson(oversized)).rejects.toThrow(/too large/iu);
    expect(isEvidenceJsonRequest(new Request("http://localhost", {
      headers: { "content-type": "text/plain" }
    }))).toBe(false);
  });

  it("builds attachment-only, injection-safe content disposition", () => {
    const header = contentDisposition("report\r\nX-Evil: yes; résumé's.csv");
    expect(header).toMatch(/^attachment;/u);
    expect(header).not.toContain("\r");
    expect(header).not.toContain("\n");
    expect(header).not.toContain("X-Evil: yes");
    expect(header).toContain("%27");
  });
});
