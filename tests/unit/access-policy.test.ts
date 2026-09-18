import { describe, expect, it } from "vitest";
import { authorize, canDelegateGrant, type EffectiveGrant } from "@bm/domain";

const locationA = "00000000-0000-4000-8000-00000000000a";
const locationB = "00000000-0000-4000-8000-00000000000b";

const managerGrant: EffectiveGrant = {
  locationId: locationA,
  feature: "location_assignments",
  actions: ["view", "manage_assignments"],
  fields: ["name", "role"],
  canDelegate: true
};

describe("BM-007 deny-by-default authorization", () => {
  it("requires an explicit matching action, feature, location and field", () => {
    const subject = { grants: [managerGrant] };
    expect(authorize(subject, { feature: "location_assignments", action: "view", locationId: locationA, fields: ["name"] }).allowed).toBe(true);
    expect(authorize(subject, { feature: "location_assignments", action: "approve", locationId: locationA }).allowed).toBe(false);
    expect(authorize(subject, { feature: "payroll", action: "view", locationId: locationA }).allowed).toBe(false);
    expect(authorize(subject, { feature: "location_assignments", action: "view", locationId: locationB }).allowed).toBe(false);
    expect(authorize(subject, { feature: "location_assignments", action: "view", locationId: locationA, fields: ["employee_rate"] }).allowed).toBe(false);
  });

  it("keeps READ_ONLY support technically read-only and FULL explicitly scoped", () => {
    const readOnly = { grants: [], support: {
      scopeContractVersion: 1, mode: "READ_ONLY" as const, locations: [locationA],
      recordTypes: ["locations" as const], publicActions: ["view" as const], publicFields: ["name"]
    } };
    expect(authorize(readOnly, { feature: "about", action: "view", locationId: locationA, fields: ["name"] }).allowed).toBe(true);
    expect(authorize(readOnly, { feature: "about", action: "edit", locationId: locationA, mutation: true }).reason).toBe("read_only");
    const full = { grants: [], support: {
      ...readOnly.support, mode: "FULL" as const, publicActions: ["view" as const, "edit" as const]
    } };
    expect(authorize(full, { feature: "about", action: "edit", locationId: locationA, mutation: true }).allowed).toBe(true);
    expect(authorize(full, { feature: "about", action: "edit", locationId: locationB, mutation: true }).allowed).toBe(false);
    expect(authorize(full, { feature: "payroll", action: "view", locationId: locationA }).allowed).toBe(false);
  });

  it.each(["READ_ONLY", "FULL"] as const)("treats an empty %s support location scope as no locations", (mode) => {
    const support = {
      scopeContractVersion: 1, mode, locations: [], recordTypes: ["locations" as const],
      publicActions: ["view" as const], publicFields: ["name"]
    };
    expect(authorize({ grants: [], support }, {
      feature: "about", action: "view", locationId: locationA, fields: ["name"]
    }).allowed).toBe(false);
    expect(authorize({ grants: [], support }, {
      feature: "about", action: "view", fields: ["name"]
    }).allowed).toBe(false);
  });

  it.each(["READ_ONLY", "FULL"] as const)("requires explicit enumeration for %s support", (mode) => {
    const subject = { grants: [], support: {
      scopeContractVersion: 1, mode, locations: [locationA, locationB], recordTypes: ["locations" as const],
      publicActions: ["view" as const], publicFields: ["name"]
    } };
    expect(authorize(subject, { feature: "about", action: "view", locationId: locationA, fields: ["name"] }).allowed)
      .toBe(true);
    expect(authorize(subject, { feature: "about", action: "view", locationId: locationB, fields: ["name"] }).allowed)
      .toBe(true);
    expect(authorize({ ...subject, support: { ...subject.support, locations: [locationA] } }, {
      feature: "about", action: "view", locationId: locationB, fields: ["name"]
    }).allowed).toBe(false);
  });

  it("BM-011 R1 legacy grants cannot bypass canonical support scope", () => {
    const legacy = { grants: [], support: {
      scopeContractVersion: 0,
      mode: "READ_ONLY" as const,
      locations: [locationA],
      recordTypes: [],
      publicActions: ["view" as const],
      publicFields: ["*"],
      features: ["about"],
      actions: ["view" as const],
      fields: ["*"]
    } };
    expect(authorize(legacy, {
      feature: "about", action: "view", locationId: locationA, fields: ["arbitrary_private_field"]
    }).allowed).toBe(false);
    expect(authorize({ grants: [], support: { ...legacy.support, scopeContractVersion: 2 } }, {
      feature: "about", action: "view", locationId: locationA, fields: ["*"]
    }).allowed).toBe(false);
    expect(authorize({ grants: [], support: {
      ...legacy.support,
      scopeContractVersion: 1,
      recordTypes: ["locations" as const],
      publicFields: []
    } }, {
      feature: "about", action: "view", locationId: locationA, fields: ["name"]
    }).allowed).toBe(false);
    expect(authorize({ grants: [], support: {
      ...legacy.support,
      scopeContractVersion: 1,
      recordTypes: ["locations" as const],
      publicFields: ["name"],
      features: ["about", "integration_settings"]
    } }, {
      feature: "integration_settings", action: "view", locationId: locationA, fields: ["name"]
    }).allowed).toBe(false);
  });

  it("never permits protected-owner mutation and constrains delegation", () => {
    expect(authorize({ grants: [managerGrant] }, {
      feature: "location_assignments", action: "manage_assignments", locationId: locationA,
      mutation: true, protectedOwnerMutation: true
    }).reason).toBe("protected_owner");
    expect(canDelegateGrant("actor", "subject", [managerGrant], { ...managerGrant, actions: ["view"] })).toBe(true);
    expect(canDelegateGrant("actor", "actor", [managerGrant], managerGrant)).toBe(false);
    expect(canDelegateGrant("actor", "subject", [managerGrant], { ...managerGrant, locationId: locationB })).toBe(false);
    expect(canDelegateGrant("actor", "subject", [managerGrant], { ...managerGrant, actions: ["approve"] })).toBe(false);
  });

  it("allows a tenant-wide owner evidence grant to delegate an explicit location scope", () => {
    const ownerEvidence: EffectiveGrant = {
      locationId: null, feature: "evidence", actions: ["view", "create", "edit"],
      fields: ["*"], canDelegate: true
    };
    const managerEvidence: EffectiveGrant = {
      locationId: locationA, feature: "evidence", actions: ["view", "create"],
      fields: ["evidence"], canDelegate: false
    };
    expect(canDelegateGrant("owner", "manager", [ownerEvidence], managerEvidence)).toBe(true);
    expect(authorize({ grants: [ownerEvidence] }, {
      locationId: locationA, feature: "evidence", action: "view", fields: ["unrelated_internal_field"]
    }).allowed).toBe(true);
  });
});
